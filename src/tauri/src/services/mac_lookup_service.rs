use crate::models::{ActionResult, MacLookupMatch, MacLookupProgress, MacLookupResult};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::process::Command;
use tokio::sync::{broadcast, Semaphore};
use tokio_util::sync::CancellationToken;

const DEFAULT_MAX_HOSTS: usize = 4096;
const DEFAULT_CONCURRENCY: usize = 64;
const DEFAULT_TIMEOUT_MS: u64 = 250;

pub fn normalize_mac_address(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let delim_re = Regex::new(r"^(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$").ok()?;
    let plain_re = Regex::new(r"^[0-9a-fA-F]{12}$").ok()?;
    if !delim_re.is_match(trimmed) && !plain_re.is_match(trimmed) {
        return None;
    }
    Some(trimmed.replace([':', '-'], "").to_uppercase())
}

pub fn format_mac_colon(normalized_12_hex: &str) -> String {
    let clean = normalized_12_hex.replace([':', '-'], "").to_uppercase();
    if clean.len() != 12 {
        return normalized_12_hex.to_string();
    }
    clean
        .as_bytes()
        .chunks(2)
        .map(|c| std::str::from_utf8(c).unwrap_or(""))
        .collect::<Vec<_>>()
        .join(":")
}

pub fn ipv4_to_u32(ip: &str) -> Result<u32, String> {
    let parsed: Ipv4Addr = ip
        .parse()
        .map_err(|_| format!("无效的 IPv4 地址：{}", ip))?;
    Ok(u32::from(parsed))
}

pub fn u32_to_ipv4(num: u32) -> String {
    Ipv4Addr::from(num).to_string()
}

pub fn expand_cidrs_to_targets(
    cidrs: &[String],
    local_ips: &[String],
    max_hosts: usize,
) -> (Vec<String>, Vec<String>) {
    let local_set: HashSet<&str> = local_ips.iter().map(|s| s.as_str()).collect();
    let mut address_set: HashSet<u32> = HashSet::new();
    let mut skipped = Vec::new();

    for cidr in cidrs {
        let parts: Vec<&str> = cidr.trim().split('/').collect();
        if parts.len() != 2 {
            continue;
        }
        let Ok(prefix) = parts[1].parse::<u32>() else {
            continue;
        };
        if prefix > 32 {
            continue;
        }
        let Ok(addr_num) = ipv4_to_u32(parts[0]) else {
            continue;
        };
        let mask: u32 = if prefix == 0 {
            0
        } else {
            u32::MAX << (32 - prefix)
        };
        let network = addr_num & mask;
        let size: u64 = 1u64 << (32 - prefix);
        let mut first = network as u64;
        let mut last = network as u64 + size - 1;
        if prefix <= 30 {
            first += 1;
            last -= 1;
        }
        let host_count = (last - first + 1) as usize;
        if host_count > max_hosts {
            skipped.push(cidr.clone());
            continue;
        }
        for v in first..=last {
            let ip_u32 = v as u32;
            let ip_str = u32_to_ipv4(ip_u32);
            if !local_set.contains(ip_str.as_str()) {
                address_set.insert(ip_u32);
            }
            if address_set.len() >= max_hosts {
                break;
            }
        }
    }

    let mut nums: Vec<u32> = address_set.into_iter().collect();
    nums.sort_unstable();
    let targets = nums.into_iter().map(u32_to_ipv4).collect();
    (targets, skipped)
}

async fn read_arp_table() -> Vec<MacLookupMatch> {
    let mut matches = Vec::new();

    #[cfg(target_os = "linux")]
    if let Ok(content) = tokio::fs::read_to_string("/proc/net/arp").await {
        for line in content.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() >= 6 {
                if let Some(norm) = normalize_mac_address(cols[3]) {
                    if norm != "000000000000" && norm != "FFFFFFFFFFFF" {
                        matches.push(MacLookupMatch {
                            ip: cols[0].to_string(),
                            mac: format_mac_colon(&norm),
                            interface_index: 0,
                            interface_alias: Some(cols[5].to_string()),
                            state: if cols[2] == "0x2" {
                                "Reachable".to_string()
                            } else {
                                "Stale".to_string()
                            },
                        });
                    }
                }
            }
        }
        if !matches.is_empty() {
            return matches;
        }
    }

    let mut cmd = Command::new("arp");
    cmd.arg("-a");
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x08000000);
    }

    if let Ok(out) = cmd.output().await {
        let text = String::from_utf8_lossy(&out.stdout);
        let ip_re = Regex::new(r"(\d{1,3}(?:\.\d{1,3}){3})").unwrap();
        let mac_re = Regex::new(r"([0-9a-fA-F]{1,2}(?:[:-][0-9a-fA-F]{1,2}){5})").unwrap();

        for line in text.lines() {
            let Some(ip_cap) = ip_re.captures(line) else {
                continue;
            };
            let Some(mac_cap) = mac_re.captures(line) else {
                continue;
            };
            let raw_mac = mac_cap.get(1).unwrap().as_str();
            let padded: String = raw_mac
                .split([':', '-'])
                .map(|seg| format!("{:0>2}", seg))
                .collect::<Vec<_>>()
                .join(":");
            if let Some(norm) = normalize_mac_address(&padded) {
                if norm == "000000000000" || norm == "FFFFFFFFFFFF" {
                    continue;
                }
                matches.push(MacLookupMatch {
                    ip: ip_cap.get(1).unwrap().as_str().to_string(),
                    mac: format_mac_colon(&norm),
                    interface_index: 0,
                    interface_alias: None,
                    state: "Reachable".to_string(),
                });
            }
        }
    }

    matches
}

fn discover_local_ipv4_cidrs() -> (Vec<String>, Vec<String>) {
    let mut cidrs = Vec::new();
    let mut local_ips = Vec::new();
    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            if iface.is_loopback() {
                continue;
            }
            if let if_addrs::IfAddr::V4(v4) = iface.addr {
                let ip = v4.ip;
                if ip.is_link_local() || ip.is_unspecified() {
                    continue;
                }
                let mask_u32 = u32::from(v4.netmask);
                let prefix = mask_u32.count_ones();
                local_ips.push(ip.to_string());
                if (16..=30).contains(&prefix) {
                    cidrs.push(format!("{}/{}", ip, prefix));
                }
            }
        }
    }
    (cidrs, local_ips)
}

async fn probe_host(ip: String, timeout_ms: u64) {
    // Sending a tiny UDP datagram to port 9 triggers kernel ARP resolution on LAN without needing root/raw sockets.
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0").await {
        if let Ok(addr) = format!("{}:9", ip).parse::<SocketAddr>() {
            let _ = tokio::time::timeout(
                Duration::from_millis(timeout_ms),
                sock.send_to(b"\x00", addr),
            )
            .await;
        }
    }
}

pub struct MacLookupService {
    active_cancel: RwLock<Option<CancellationToken>>,
    progress_tx: broadcast::Sender<MacLookupProgress>,
}

impl MacLookupService {
    pub fn new() -> Arc<Self> {
        let (progress_tx, _) = broadcast::channel(64);
        Arc::new(Self {
            active_cancel: RwLock::new(None),
            progress_tx,
        })
    }

    pub fn subscribe_progress(&self) -> broadcast::Receiver<MacLookupProgress> {
        self.progress_tx.subscribe()
    }

    fn emit_progress(&self, progress: MacLookupProgress) {
        let _ = self.progress_tx.send(progress);
    }

    pub fn cancel(&self) {
        if let Some(tok) = self.active_cancel.write().unwrap().take() {
            tok.cancel();
        }
    }

    pub fn dispose(&self) {
        self.cancel();
    }

    pub async fn find_ip_by_mac(&self, raw_mac: &str) -> ActionResult<MacLookupResult> {
        let Some(norm_mac) = normalize_mac_address(raw_mac) else {
            return ActionResult::err("MAC 地址格式无效，请输入如 AA:BB:CC:DD:EE:FF 的地址");
        };
        let display_mac = format_mac_colon(&norm_mac);

        self.cancel();
        let cancel = CancellationToken::new();
        *self.active_cancel.write().unwrap() = Some(cancel.clone());

        let started = Instant::now();
        self.emit_progress(MacLookupProgress {
            stage: "cache".to_string(),
            message: format!("正在检查本机 ARP 缓存 ({})...", display_mac),
            percent: 10,
            scanned: None,
            total: None,
        });

        let cached = filter_by_mac(read_arp_table().await, &display_mac);
        if !cached.is_empty() {
            self.emit_progress(MacLookupProgress {
                stage: "done".to_string(),
                message: format!("在 ARP 缓存中找到 {} 个匹配项", cached.len()),
                percent: 100,
                scanned: Some(0),
                total: Some(0),
            });
            return ActionResult::ok(MacLookupResult {
                mac: display_mac,
                matches: cached,
                from_cache: true,
                elapsed_ms: started.elapsed().as_millis() as u64,
                scanned_hosts: 0,
            });
        }

        if cancel.is_cancelled() {
            return ActionResult::err("已取消查找");
        }

        self.emit_progress(MacLookupProgress {
            stage: "discover".to_string(),
            message: "正在发现本机局域网子网...".to_string(),
            percent: 20,
            scanned: None,
            total: None,
        });

        let (cidrs, local_ips) = discover_local_ipv4_cidrs();
        let (targets, _skipped) = expand_cidrs_to_targets(&cidrs, &local_ips, DEFAULT_MAX_HOSTS);
        let total = targets.len();

        if total == 0 {
            self.emit_progress(MacLookupProgress {
                stage: "done".to_string(),
                message: "未发现可扫描的局域网子网".to_string(),
                percent: 100,
                scanned: Some(0),
                total: Some(0),
            });
            return ActionResult::ok(MacLookupResult {
                mac: display_mac,
                matches: Vec::new(),
                from_cache: false,
                elapsed_ms: started.elapsed().as_millis() as u64,
                scanned_hosts: 0,
            });
        }

        let sem = Arc::new(Semaphore::new(DEFAULT_CONCURRENCY));
        let scanned_counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut handles = Vec::with_capacity(total);

        for ip in targets {
            if cancel.is_cancelled() {
                break;
            }
            let permit = match sem.clone().acquire_owned().await {
                Ok(p) => p,
                Err(_) => break,
            };
            let cancel_clone = cancel.clone();
            let counter_clone = scanned_counter.clone();
            let tx_clone = self.progress_tx.clone();
            handles.push(tokio::spawn(async move {
                if !cancel_clone.is_cancelled() {
                    probe_host(ip, DEFAULT_TIMEOUT_MS).await;
                }
                let done = counter_clone.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                if done % 32 == 0 || done == total {
                    let pct = (20 + (done * 70 / total.max(1))).min(90) as u8;
                    let _ = tx_clone.send(MacLookupProgress {
                        stage: "scan".to_string(),
                        message: format!("正在扫描局域网主机 ({}/{})...", done, total),
                        percent: pct,
                        scanned: Some(done),
                        total: Some(total),
                    });
                }
                drop(permit);
            }));
        }

        for h in handles {
            let _ = h.await;
        }

        if cancel.is_cancelled() {
            return ActionResult::err("已取消查找");
        }

        tokio::time::sleep(Duration::from_millis(120)).await;
        let found = filter_by_mac(read_arp_table().await, &display_mac);
        let scanned = scanned_counter.load(std::sync::atomic::Ordering::Relaxed);

        self.emit_progress(MacLookupProgress {
            stage: "done".to_string(),
            message: if found.is_empty() {
                "扫描完成，未在局域网找到对应 MAC 设备".to_string()
            } else {
                format!("扫描完成，找到 {} 个匹配项", found.len())
            },
            percent: 100,
            scanned: Some(scanned),
            total: Some(total),
        });

        ActionResult::ok(MacLookupResult {
            mac: display_mac,
            matches: found,
            from_cache: false,
            elapsed_ms: started.elapsed().as_millis() as u64,
            scanned_hosts: scanned,
        })
    }
}

fn filter_by_mac(all: Vec<MacLookupMatch>, target_colon: &str) -> Vec<MacLookupMatch> {
    let mut by_ip: HashMap<String, MacLookupMatch> = HashMap::new();
    for m in all {
        if m.mac.eq_ignore_ascii_case(target_colon) {
            by_ip.entry(m.ip.clone()).or_insert(m);
        }
    }
    let mut out: Vec<MacLookupMatch> = by_ip.into_values().collect();
    out.sort_by(|a, b| a.ip.cmp(&b.ip));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_mac_formats() {
        assert_eq!(
            normalize_mac_address("14:78:30:1e:46:86").as_deref(),
            Some("1478301E4686")
        );
        assert_eq!(
            normalize_mac_address("14-78-30-1e-46-86").as_deref(),
            Some("1478301E4686")
        );
        assert_eq!(
            normalize_mac_address("1478301e4686").as_deref(),
            Some("1478301E4686")
        );
        assert_eq!(normalize_mac_address("invalid"), None);
        assert_eq!(format_mac_colon("1478301E4686"), "14:78:30:1E:46:86");
    }

    #[test]
    fn expands_cidr_excluding_local_ip() {
        let (targets, skipped) = expand_cidrs_to_targets(
            &["192.168.1.10/30".to_string()],
            &["192.168.1.9".to_string()],
            4096,
        );
        assert!(skipped.is_empty());
        assert_eq!(targets, vec!["192.168.1.10"]);
    }
}
