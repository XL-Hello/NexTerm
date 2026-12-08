use crate::models::{
    SaveSshConfigEntryInput, SshConfigHostEntry, SshConfigPathInfo, SshConfigUpsertResult,
    SshConfigUpsertStatus,
};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::{self, ErrorKind};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const CONFIG_CHANGED: &str =
    "SSH config changed on disk or its path changed. Refresh the list and try again.";

#[derive(Default)]
pub struct SshConfigService {
    edits: Mutex<()>,
}

impl SshConfigService {
    pub fn resolve_path(&self, custom: Option<&str>) -> Result<SshConfigPathInfo, String> {
        self.resolve_paths(custom, Vec::new())
    }

    pub fn resolve_paths(
        &self,
        custom: Option<&str>,
        saved_paths: Vec<String>,
    ) -> Result<SshConfigPathInfo, String> {
        let default = super::default_ssh_config_path()
            .ok_or_else(|| "Could not locate the home directory".to_string())?;
        let custom = custom.map(str::trim).filter(|value| !value.is_empty());
        let effective = custom
            .map(super::expand_home_path)
            .unwrap_or_else(|| default.clone());
        Ok(SshConfigPathInfo {
            exists: effective.is_file(),
            effective_path: effective.to_string_lossy().into_owned(),
            default_path: default.to_string_lossy().into_owned(),
            is_custom: custom.is_some(),
            saved_paths: saved_paths
                .iter()
                .map(|path| super::expand_home_path(path).to_string_lossy().into_owned())
                .collect(),
        })
    }

    pub fn list_entries(&self, path: &Path) -> Result<Vec<SshConfigHostEntry>, String> {
        let snapshot = Snapshot::read(path).map_err(|error| error.to_string())?;
        Ok(snapshot
            .document()
            .blocks(&snapshot.version())
            .into_iter()
            .filter_map(|block| block.entry)
            .collect())
    }

    pub fn upsert_entry(
        &self,
        path: &Path,
        input: SaveSshConfigEntryInput,
    ) -> Result<SshConfigUpsertResult, String> {
        if !is_concrete_host(&input.host) {
            return Err("Host must be one nonempty alias without whitespace or wildcards".into());
        }
        for value in [&input.host_name, &input.user, &input.identity_file]
            .into_iter()
            .flatten()
        {
            if value.contains(['\r', '\n', '\0']) {
                return Err("SSH config values cannot contain line breaks or NUL".into());
            }
        }
        let preserve_port = input.preserve_port.unwrap_or(false);
        if !preserve_port && input.port == Some(0) {
            return Err("Port must be greater than zero".into());
        }
        let _edit = self.edits.lock().unwrap();
        let _file_edit = lock_config_write(path).map_err(|error| error.to_string())?;
        let snapshot = Snapshot::read(path).map_err(|error| error.to_string())?;
        let version = snapshot.version();
        let mut document = snapshot.document();
        let blocks = document.blocks(&version);
        let overwrite = input.overwrite_existing.unwrap_or(false);
        if !snapshot.matches(
            input.expected_path.as_deref(),
            input.expected_file_version.as_deref(),
        ) || (overwrite
            && (input.expected_path.is_none() || input.expected_file_version.is_none()))
            || (input.block_index.is_some() && input.expected_file_version.is_none())
        {
            return Ok(snapshot.result(SshConfigUpsertStatus::VersionChanged, None, None));
        }
        let original = if let Some(index) = input.block_index {
            let block = blocks.get(index).filter(|block| {
                block.entry.as_ref().is_some_and(|entry| {
                    input
                        .original_host
                        .as_ref()
                        .map_or(true, |host| entry.host == *host)
                })
            });
            let Some(block) = block else {
                return Ok(snapshot.result(SshConfigUpsertStatus::VersionChanged, None, None));
            };
            Some(block)
        } else if let Some(host) = input.original_host.as_deref() {
            let Some(block) = unique_block(&blocks, host)? else {
                return Ok(snapshot.result(SshConfigUpsertStatus::VersionChanged, None, None));
            };
            Some(block)
        } else {
            None
        };

        // Editing a particular block without changing its alias cannot replace another block.
        let conflict = if original
            .and_then(|block| block.entry.as_ref())
            .is_some_and(|entry| entry.host == input.host)
        {
            None
        } else {
            unique_block(&blocks, &input.host)?
        };
        if let Some(block) = conflict.filter(|_| !overwrite) {
            return Ok(snapshot.result(SshConfigUpsertStatus::Conflict, None, block.entry.clone()));
        }
        if overwrite && conflict.is_none() {
            return Ok(snapshot.result(SshConfigUpsertStatus::VersionChanged, None, None));
        }

        let port = input.port.map(|port| port.to_string());
        let mut fields = vec![
            ("HostName", nonempty(input.host_name.as_deref())),
            ("User", nonempty(input.user.as_deref())),
        ];
        if !preserve_port {
            fields.push(("Port", port.as_deref()));
        }
        fields.push(("IdentityFile", nonempty(input.identity_file.as_deref())));

        let saved_line = if let Some(block) = original.or(conflict) {
            let edited = document.edit_block(block, &input.host, fields);
            // A confirmed rename keeps the original block's options and removes the collision.
            match conflict.filter(|_| original.is_some()) {
                Some(other) if other.lines.start > block.lines.start => {
                    document.delete_block(other);
                    document.lines.splice(block.lines.clone(), edited);
                    block.lines.start
                }
                Some(other) => {
                    document.lines.splice(block.lines.clone(), edited);
                    block.lines.start - document.delete_block(other)
                }
                None => {
                    document.lines.splice(block.lines.clone(), edited);
                    block.lines.start
                }
            }
        } else {
            document.insert_block(&blocks, &input.host, fields)
        };

        let contents = document.contents();
        if !snapshot.write(path, &contents)? {
            let latest = Snapshot::read(path).map_err(|error| error.to_string())?;
            return Ok(latest.result(SshConfigUpsertStatus::VersionChanged, None, None));
        }
        let saved = Snapshot {
            path: snapshot.path,
            contents: Some(contents),
        };
        let entry = document
            .blocks(&saved.version())
            .into_iter()
            .find(|block| block.lines.start == saved_line)
            .and_then(|block| block.entry);
        Ok(saved.result(SshConfigUpsertStatus::Saved, entry, None))
    }

    pub fn delete_entry(
        &self,
        path: &Path,
        host: &str,
        block_index: Option<usize>,
        expected_file_version: Option<&str>,
    ) -> Result<(), String> {
        let _edit = self.edits.lock().unwrap();
        let _file_edit = lock_config_write(path).map_err(|error| error.to_string())?;
        let snapshot = Snapshot::read(path).map_err(|error| error.to_string())?;
        let version = snapshot.version();
        if (block_index.is_some() && expected_file_version.is_none())
            || expected_file_version.is_some_and(|expected| expected != version)
        {
            return Err(CONFIG_CHANGED.into());
        }
        let mut document = snapshot.document();
        let blocks = document.blocks(&version);
        let block = if let Some(index) = block_index {
            Some(
                blocks
                    .get(index)
                    .filter(|block| block.entry.as_ref().is_some_and(|entry| entry.host == host))
                    .ok_or(CONFIG_CHANGED)?,
            )
        } else {
            unique_block(&blocks, host)?
        };
        if let Some(block) = block {
            document.delete_block(block);
            if !snapshot.write(path, &document.contents())? {
                return Err(CONFIG_CHANGED.into());
            }
        }
        Ok(())
    }
}

struct Block {
    lines: Range<usize>,
    entry: Option<SshConfigHostEntry>,
}

fn unique_block<'a>(blocks: &'a [Block], host: &str) -> Result<Option<&'a Block>, String> {
    let mut matches = blocks
        .iter()
        .filter(|block| block.entry.as_ref().is_some_and(|entry| entry.host == host));
    let block = matches.next();
    if matches.next().is_some() {
        return Err(format!("Several SSH config blocks match Host {host}. Select the exact block in Local SSH Manager."));
    }
    Ok(block)
}

#[derive(PartialEq, Eq)]
struct Snapshot {
    path: PathBuf,
    contents: Option<String>,
}

impl Snapshot {
    fn read(path: &Path) -> io::Result<Self> {
        let path = canonical_config_path(path)?;
        let contents = match fs::read_to_string(&path) {
            Ok(text) => Some(text),
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => {
                return Err(io::Error::new(
                    error.kind(),
                    format!("Could not read {}: {error}", path.display()),
                ))
            }
        };
        Ok(Self { path, contents })
    }

    fn version(&self) -> String {
        let mut hasher = DefaultHasher::new();
        self.path.hash(&mut hasher);
        self.contents.hash(&mut hasher);
        format!("{:016x}", hasher.finish())
    }

    fn matches(&self, path: Option<&str>, version: Option<&str>) -> bool {
        path.map_or(true, |path| {
            let path = Path::new(path);
            path == self.path || canonical_config_path(path).is_ok_and(|path| path == self.path)
        })
            && version.map_or(true, |version| version == self.version())
    }

    fn document(&self) -> Document {
        Document::parse(self.contents.as_deref().unwrap_or_default())
    }

    fn result(
        &self,
        status: SshConfigUpsertStatus,
        entry: Option<SshConfigHostEntry>,
        existing_entry: Option<SshConfigHostEntry>,
    ) -> SshConfigUpsertResult {
        SshConfigUpsertResult {
            status,
            entry,
            existing_entry,
            effective_path: self.path.to_string_lossy().into_owned(),
            file_version: self.version(),
        }
    }

    fn write(&self, requested_path: &Path, contents: &str) -> Result<bool, String> {
        let mut changed = false;
        let result = super::write_atomic_checked(&self.path, contents.as_bytes(), || {
            if Self::read(requested_path)? != *self {
                changed = true;
                return Err(io::Error::other(CONFIG_CHANGED));
            }
            Ok(())
        });
        match result {
            Ok(()) => Ok(true),
            Err(error)
                if changed
                    || error.kind() == ErrorKind::AlreadyExists && self.contents.is_none() =>
            {
                Ok(false)
            }
            Err(error) => Err(format!("Could not save {}: {error}", self.path.display())),
        }
    }
}

fn canonical_config_path(path: &Path) -> io::Result<PathBuf> {
    match fs::canonicalize(path) {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            // Normalize the existing prefix when the config or its directories are new.
            let parent = path.parent().ok_or(error)?;
            Ok(canonical_config_path(if parent.as_os_str().is_empty() {
                Path::new(".")
            } else {
                parent
            })?
            .join(path.file_name().ok_or(ErrorKind::InvalidInput)?))
        }
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
fn lock_config_write(_: &Path) -> io::Result<impl Drop> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::ptr::null;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(
            attributes: *const std::ffi::c_void,
            initial_owner: i32,
            name: *const u16,
        ) -> RawHandle;
        fn WaitForSingleObject(handle: RawHandle, milliseconds: u32) -> u32;
        fn ReleaseMutex(handle: RawHandle) -> i32;
    }
    struct WriteLock(OwnedHandle);
    impl Drop for WriteLock {
        fn drop(&mut self) {
            unsafe { ReleaseMutex(self.0.as_raw_handle()) };
        }
    }

    // The same mutex covers two NexTerm processes even if they spell the config path differently.
    let name: Vec<_> = "Local\\NexTerm.SshConfig.Write"
        .encode_utf16()
        .chain([0])
        .collect();
    let raw = unsafe { CreateMutexW(null(), 0, name.as_ptr()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    match unsafe { WaitForSingleObject(handle.as_raw_handle(), 5_000) } {
        0 | 0x80 => Ok(WriteLock(handle)), // Acquired or previous owner exited.
        0x102 => Err(io::Error::new(
            ErrorKind::TimedOut,
            "Another NexTerm instance is writing SSH config",
        )),
        _ => Err(io::Error::last_os_error()),
    }
}

#[cfg(unix)]
fn lock_config_write(path: &Path) -> io::Result<fs::File> {
    use std::os::fd::AsRawFd;
    extern "C" {
        fn flock(fd: std::ffi::c_int, operation: std::ffi::c_int) -> std::ffi::c_int;
    }

    let path = canonical_config_path(path)?;
    for parent in path.ancestors().skip(1) {
        match fs::File::open(parent) {
            Ok(dir) => {
                const LOCK_EX: std::ffi::c_int = 2;
                loop {
                    if unsafe { flock(dir.as_raw_fd(), LOCK_EX) } == 0 {
                        return Ok(dir);
                    }
                    let error = io::Error::last_os_error();
                    if error.kind() != ErrorKind::Interrupted {
                        return Err(error);
                    }
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        }
    }
    Err(ErrorKind::NotFound.into())
}

struct Document {
    lines: Vec<String>,
    newline: &'static str,
    bom: bool,
}

impl Document {
    fn parse(text: &str) -> Self {
        let newline = match text.find('\n') {
            Some(index) if text[..index].ends_with('\r') => "\r\n",
            _ => "\n",
        };
        let without_bom = text.strip_prefix('\u{feff}');
        Self {
            lines: without_bom
                .unwrap_or(text)
                .split_inclusive('\n')
                .map(str::to_owned)
                .collect(),
            newline,
            bom: without_bom.is_some(),
        }
    }

    fn contents(&self) -> String {
        let mut contents = if self.bom {
            "\u{feff}".to_owned()
        } else {
            String::new()
        };
        for line in &self.lines {
            contents.push_str(line);
        }
        contents
    }

    fn blocks(&self, version: &str) -> Vec<Block> {
        let headers: Vec<_> = self
            .lines
            .iter()
            .enumerate()
            .filter_map(|(index, line)| {
                let directive = Directive::parse(line)?;
                if directive.key.eq_ignore_ascii_case("Host")
                    || directive.key.eq_ignore_ascii_case("Match")
                {
                    Some((index, directive))
                } else {
                    None
                }
            })
            .collect();
        headers
            .iter()
            .enumerate()
            .map(|(index, (start, header))| {
                let next = headers
                    .get(index + 1)
                    .map_or(self.lines.len(), |(index, _)| *index);
                let end = self.lines[*start + 1..next]
                    .iter()
                    .rposition(|line| !is_trivia(line))
                    .map_or(*start + 1, |offset| *start + 2 + offset);
                let lines = *start..end;
                let entry = if header.key.eq_ignore_ascii_case("Host") {
                    header
                        .single_argument()
                        .filter(|arg| is_concrete_host(&arg.value))
                        .map(|arg| self.entry(arg.value, lines.clone(), index, version))
                } else {
                    None
                };
                Block { lines, entry }
            })
            .collect()
    }

    fn entry(
        &self,
        host: String,
        lines: Range<usize>,
        block_index: usize,
        version: &str,
    ) -> SshConfigHostEntry {
        let body = &self.lines[lines.start + 1..lines.end];
        let field = |key: &str| {
            body.iter()
                .filter_map(|line| Directive::parse(line))
                .find(|directive| directive.key.eq_ignore_ascii_case(key))
                .and_then(|directive| directive.single_argument())
                .map(|arg| arg.value)
        };
        SshConfigHostEntry {
            block_index,
            file_version: version.into(),
            host,
            host_name: field("HostName"),
            user: field("User"),
            port: field("Port")
                .and_then(|port| port.parse().ok())
                .filter(|&port| port != 0),
            identity_file: field("IdentityFile"),
            is_managed_compatible: true,
            // Source lines are one-based and inclusive.
            raw_line_start: lines.start + 1,
            raw_line_end: lines.end,
        }
    }

    fn edit_block(
        &self,
        block: &Block,
        host: &str,
        fields: Vec<(&str, Option<&str>)>,
    ) -> Vec<String> {
        let mut lines = self.lines[block.lines.clone()].to_vec();
        let header = Directive::parse(&lines[0]).expect("managed Host header");
        let newline = line_ending(&lines[0]).unwrap_or(self.newline);
        let indent = lines[1..]
            .iter()
            .find_map(|line| Directive::parse(line).map(|directive| directive.indent.to_owned()))
            .unwrap_or_else(|| format!("{}    ", header.indent));
        let had_final_newline = lines.last().is_some_and(|line| line.ends_with('\n'));
        lines[0] = header.with_value(host);
        for (key, value) in fields {
            let mut index = 1;
            let mut found = false;
            while index < lines.len() {
                if let Some(directive) =
                    Directive::parse(&lines[index]).filter(|d| d.key.eq_ignore_ascii_case(key))
                {
                    found = true;
                    if let Some(value) = value {
                        lines[index] = directive.with_value(value);
                        break;
                    }
                    if let Some(comment) = directive.comment_line() {
                        lines[index] = comment;
                    } else {
                        lines.remove(index);
                        index -= 1;
                    }
                    if key == "IdentityFile" {
                        break;
                    }
                }
                index += 1;
            }
            if let Some(value) = value.filter(|_| !found) {
                ensure_newline(lines.last_mut(), newline);
                lines.push(format!(
                    "{indent}{key} {}{newline}",
                    encode_value(value, None)
                ));
            }
        }
        if !had_final_newline {
            let last = lines.last_mut().expect("managed Host header");
            last.truncate(last.len() - line_ending(last).map_or(0, str::len));
        }
        lines
    }

    fn insert_block(
        &mut self,
        blocks: &[Block],
        host: &str,
        fields: Vec<(&str, Option<&str>)>,
    ) -> usize {
        // Put explicit aliases before broad Host and Match defaults, which can win on first use.
        let insert_at =
            blocks
                .iter()
                .find(|block| block.entry.is_none())
                .map_or(self.lines.len(), |block| {
                    self.lines[..block.lines.start]
                        .iter()
                        .rposition(|line| !is_trivia(line))
                        .map_or(0, |index| index + 1)
                });
        let newline = self.newline;
        let mut inserted = Vec::new();
        if let Some(previous) = insert_at
            .checked_sub(1)
            .and_then(|index| self.lines.get_mut(index))
        {
            ensure_newline(Some(previous), newline);
            if !previous.trim().is_empty() {
                inserted.push(newline.to_owned());
            }
        }
        let host_line = insert_at + inserted.len();
        inserted.push(format!("Host {}{newline}", encode_value(host, None)));
        for (key, value) in fields {
            if let Some(value) = value {
                inserted.push(format!("    {key} {}{newline}", encode_value(value, None)));
            }
        }
        if self
            .lines
            .get(insert_at)
            .is_some_and(|line| !line.trim().is_empty())
        {
            inserted.push(newline.to_owned());
        }
        self.lines.splice(insert_at..insert_at, inserted);
        host_line
    }

    fn delete_block(&mut self, block: &Block) -> usize {
        let trailing_blanks = self.lines[block.lines.end..]
            .iter()
            .take_while(|line| line.trim().is_empty())
            .count();
        self.lines
            .drain(block.lines.start..block.lines.end + trailing_blanks);
        block.lines.len() + trailing_blanks
    }
}

fn is_concrete_host(value: &str) -> bool {
    !value.is_empty()
        && !value.contains(['*', '?', '!'])
        && !value.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn is_trivia(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.is_empty() || trimmed.starts_with('#')
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn line_ending(line: &str) -> Option<&'static str> {
    if line.ends_with("\r\n") {
        Some("\r\n")
    } else if line.ends_with('\n') {
        Some("\n")
    } else {
        None
    }
}

fn ensure_newline(line: Option<&mut String>, newline: &str) {
    if let Some(line) = line.filter(|line| !line.ends_with('\n')) {
        line.push_str(newline);
    }
}

struct Directive<'a> {
    key: &'a str,
    indent: &'a str,
    prefix: &'a str,
    arguments: &'a str,
    ending: &'a str,
}

struct Argument<'a> {
    value: String,
    raw: &'a str,
    rest: &'a str,
}

impl<'a> Directive<'a> {
    fn parse(line: &'a str) -> Option<Self> {
        let ending = line_ending(line).unwrap_or("");
        let body = &line[..line.len() - ending.len()];
        let content = body.trim_start_matches([' ', '\t']);
        if content.is_empty() || content.starts_with('#') {
            return None;
        }
        let key_end = content.find([' ', '\t', '=']).unwrap_or(content.len());
        let after_key = content[key_end..].trim_start_matches([' ', '\t']);
        let arguments = after_key
            .strip_prefix('=')
            .unwrap_or(after_key)
            .trim_start_matches([' ', '\t']);
        Some(Self {
            key: &content[..key_end],
            indent: &body[..body.len() - content.len()],
            prefix: &body[..body.len() - arguments.len()],
            arguments,
            ending,
        })
    }

    fn single_argument(&self) -> Option<Argument<'a>> {
        let arg = first_argument(self.arguments)?;
        let rest = arg.rest.trim_start_matches([' ', '\t']);
        (rest.is_empty() || rest.starts_with('#')).then_some(arg)
    }

    fn with_value(&self, value: &str) -> String {
        if let Some(arg) = self.single_argument() {
            if arg.value == value {
                return format!("{}{}{}{}", self.prefix, arg.raw, arg.rest, self.ending);
            }
            let quote = arg.raw.chars().next().filter(|c| matches!(c, '"' | '\''));
            return format!(
                "{}{}{}{}",
                self.prefix,
                encode_value(value, quote),
                arg.rest,
                self.ending
            );
        }
        let suffix = self
            .inline_comment()
            .map_or_else(String::new, |comment| format!(" {comment}"));
        format!(
            "{}{} {}{}{}",
            self.indent,
            self.key,
            encode_value(value, None),
            suffix,
            self.ending
        )
    }

    fn inline_comment(&self) -> Option<&'a str> {
        let mut rest = self.arguments;
        while let Some(arg) = first_argument(rest) {
            rest = arg.rest.trim_start_matches([' ', '\t']);
        }
        rest.starts_with('#').then_some(rest)
    }

    fn comment_line(&self) -> Option<String> {
        self.inline_comment()
            .map(|comment| format!("{}{}{}", self.indent, comment, self.ending))
    }
}

fn first_argument(text: &str) -> Option<Argument<'_>> {
    if text.is_empty() || text.starts_with('#') {
        return None;
    }
    let mut chars = text.char_indices().peekable();
    let mut value = String::new();
    let mut quote = None;
    let mut end = text.len();
    while let Some((index, c)) = chars.next() {
        match c {
            '\\' if chars.peek().is_some_and(|&(_, next)| {
                matches!(next, '\\' | '"' | '\'') || (next == ' ' && quote.is_none())
            }) =>
            {
                value.push(chars.next().expect("escaped character").1)
            }
            '"' | '\'' if quote.is_none() => quote = Some(c),
            c if Some(c) == quote => quote = None,
            ' ' | '\t' if quote.is_none() => {
                end = index;
                break;
            }
            c => value.push(c),
        }
    }
    quote.is_none().then_some(Argument {
        value,
        raw: &text[..end],
        rest: &text[end..],
    })
}

fn encode_value(value: &str, quote: Option<char>) -> String {
    let quote = quote.or_else(|| {
        (value.starts_with(['#', '='])
            || value.contains(['"', '\''])
            || value.chars().any(char::is_whitespace))
        .then_some('"')
    });
    let mut encoded = String::new();
    encoded.extend(quote);
    let mut chars = value.chars().peekable();
    while let Some(c) = chars.next() {
        if Some(c) == quote
            || (c == '\\'
                && match chars.peek() {
                    Some('\\' | '"' | '\'') => true,
                    None => quote.is_some(),
                    _ => false,
                })
        {
            encoded.push('\\');
        }
        encoded.push(c);
    }
    encoded.extend(quote);
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn input(host: &str) -> SaveSshConfigEntryInput {
        SaveSshConfigEntryInput {
            original_host: None,
            block_index: None,
            expected_path: None,
            expected_file_version: None,
            host: host.into(),
            host_name: Some("dev.example.test".into()),
            user: Some("dev".into()),
            port: Some(2202),
            identity_file: Some(r"C:\SSH Keys\id_dev".into()),
            preserve_port: None,
            overwrite_existing: None,
        }
    }

    #[test]
    fn parses_only_concrete_host_blocks() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        fs::write(
            &path,
            concat!(
                "User global\n",
                "# Development machine\n",
                "  hOsT=\"dev\" # alias\n",
                "    HoStNaMe = dev.example.test\n",
                "    USER dev\n",
                "    pOrT=2202\n",
                "    IdentityFile=\"C:\\SSH Keys\\id_dev\" # primary key\n",
                "    IdentityFile ~/.ssh/id_backup\n",
                "\n",
                "Match host dev\n",
                "    User matched\n",
                "Host *\n",
                "    Port 22\n",
                "Host foo bar\n",
                "Host server?\n",
                "Host !internal\n",
                "Host plain\n",
                "    IdentityFile ~/.ssh/my\\ key\n",
            ),
        )
        .unwrap();

        let entries = SshConfigService::default().list_entries(&path).unwrap();
        assert_eq!(entries.len(), 2);
        let first = &entries[0];
        assert_eq!(first.host, "dev");
        assert_eq!(first.host_name.as_deref(), Some("dev.example.test"));
        assert_eq!(first.user.as_deref(), Some("dev"));
        assert_eq!(first.port, Some(2202));
        assert_eq!(first.identity_file.as_deref(), Some(r"C:\SSH Keys\id_dev"));
        assert!(first.is_managed_compatible);
        assert_eq!((first.raw_line_start, first.raw_line_end), (3, 8));
        assert_eq!(entries[1].host, "plain");
        assert!(entries[1].host_name.is_none());
        assert_eq!(entries[1].identity_file.as_deref(), Some("~/.ssh/my key"));
    }

    #[test]
    fn edits_original_lines_and_preserves_port_comments_and_extra_keys() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        let original = concat!(
            "# header\n",
            "Host old # editable alias\n",
            "\thostNAME  =  old.example.test # server\n",
            "\tUser previous\n",
            "\tPORT= 2222 # leave as is\n",
            "\tIdentityFile '~/.ssh/old key' # leave note\n",
            "\tIdentityFile ~/.ssh/id_backup\n",
            "\tForwardAgent yes\n",
            "\n# next host\n",
            "Host keep\n",
            "  ProxyJump bastion"
        );
        fs::write(&path, original).unwrap();
        let mut update = input("new");
        update.original_host = Some("old".into());
        update.preserve_port = Some(true);
        let result = SshConfigService::default()
            .upsert_entry(&path, update)
            .unwrap();

        let expected = original
            .replace("Host old", "Host new")
            .replace("old.example.test", "dev.example.test")
            .replace("User previous", "User dev")
            .replace("~/.ssh/old key", r"C:\SSH Keys\id_dev");
        assert_eq!(fs::read_to_string(&path).unwrap(), expected);
        let entry = result.entry.unwrap();
        assert_eq!(entry.host, "new");
        assert_eq!(entry.port, Some(2222));
        assert_eq!(entry.identity_file.as_deref(), Some(r"C:\SSH Keys\id_dev"));
    }

    #[test]
    fn reports_a_conflict_before_overwriting_the_matching_alias() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        let original =
            "Host Dev\n  User other\n\nHost dev\n  User old\n  Port 22\n  ProxyJump bastion\n";
        fs::write(&path, original).unwrap();
        let service = SshConfigService::default();
        let result = service.upsert_entry(&path, input("dev")).unwrap();
        assert!(matches!(result.status, SshConfigUpsertStatus::Conflict));
        let existing = result.existing_entry.as_ref().unwrap();
        assert_eq!(existing.host, "dev");
        assert_eq!(existing.file_version, result.file_version);
        assert_eq!(
            Path::new(&result.effective_path),
            fs::canonicalize(&path).unwrap()
        );
        assert!(result.entry.is_none());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);

        let mut overwrite = input("dev");
        overwrite.overwrite_existing = Some(true);
        overwrite.expected_path = Some(result.effective_path);
        overwrite.expected_file_version = Some(result.file_version);
        let result = service.upsert_entry(&path, overwrite).unwrap();
        assert!(matches!(result.status, SshConfigUpsertStatus::Saved));
        assert_eq!(result.entry.unwrap().port, Some(2202));
        assert!(result.existing_entry.is_none());
        let entries = service.list_entries(&path).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].host, "Dev");
        assert_eq!(entries[0].user.as_deref(), Some("other"));
        assert!(fs::read_to_string(&path)
            .unwrap()
            .contains("  ProxyJump bastion\n"));
    }

    #[test]
    fn confirmed_rename_keeps_the_original_block_options() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        let service = SshConfigService::default();
        for original in [
            "Host target\n  User old\n\nHost source\n  Port 2300\n",
            "Host source\n  Port 2300\n\nHost target\n  User old\n",
        ] {
            fs::write(&path, original).unwrap();
            let mut update = input("target");
            update.original_host = Some("source".into());
            update.preserve_port = Some(true);
            let conflict = service.upsert_entry(&path, update.clone()).unwrap();
            assert!(matches!(conflict.status, SshConfigUpsertStatus::Conflict));
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
            update.overwrite_existing = Some(true);
            update.expected_path = Some(conflict.effective_path);
            update.expected_file_version = Some(conflict.file_version);
            assert_eq!(
                service
                    .upsert_entry(&path, update)
                    .unwrap()
                    .entry
                    .unwrap()
                    .port,
                Some(2300)
            );
            let entries = service.list_entries(&path).unwrap();
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].host, "target");
        }
    }

    #[test]
    fn edits_renames_and_deletes_only_the_selected_duplicate_block() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        let first = "Host prod\n  User first\n  Port 22\n\n";
        let second = "Host prod\n  User second\n  Port 2200\n  ProxyJump relay\n";
        let original = format!("{first}{second}");
        let service = SshConfigService::default();
        for alias in ["prod", "renamed"] {
            fs::write(&path, &original).unwrap();
            let entries = service.list_entries(&path).unwrap();
            assert_ne!(entries[0].block_index, entries[1].block_index);
            assert!(service.delete_entry(&path, "prod", None, None).is_err());

            let mut update = input(alias);
            update.original_host = Some("prod".into());
            update.preserve_port = Some(true);
            assert!(service.upsert_entry(&path, update.clone()).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
            update.block_index = Some(entries[1].block_index);
            update.expected_file_version = Some(entries[1].file_version.clone());
            let result = service.upsert_entry(&path, update).unwrap();
            assert!(matches!(result.status, SshConfigUpsertStatus::Saved));
            let edited = result.entry.unwrap();
            assert_eq!(edited.block_index, entries[1].block_index);
            assert_eq!(edited.host, alias);
            assert_eq!(edited.port, Some(2200));
            assert_eq!(edited.file_version, result.file_version);
            let contents = fs::read_to_string(&path).unwrap();
            assert!(contents.starts_with(first));
            assert!(contents[first.len()..].contains("  ProxyJump relay\n"));

            assert!(service
                .delete_entry(
                    &path,
                    "prod",
                    Some(entries[1].block_index),
                    Some(&entries[1].file_version)
                )
                .is_err());
            service
                .delete_entry(
                    &path,
                    alias,
                    Some(edited.block_index),
                    Some(&edited.file_version),
                )
                .unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), first);
        }
    }

    #[test]
    fn stale_block_index_cannot_edit_or_delete_when_lines_move() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        fs::write(&path, "Host prod\n  User first\nHost prod\n  User second\n").unwrap();
        let service = SshConfigService::default();
        let entries = service.list_entries(&path).unwrap();
        let selected = &entries[1];
        let external =
            "Host prod\n  User added\nHost prod\n  User first\nHost prod\n  User second\n";
        fs::write(&path, external).unwrap();
        let mut edit = input("prod");
        edit.original_host = Some("prod".into());
        edit.block_index = Some(selected.block_index);
        edit.expected_file_version = Some(selected.file_version.clone());
        let result = service.upsert_entry(&path, edit).unwrap();
        assert!(matches!(
            result.status,
            SshConfigUpsertStatus::VersionChanged
        ));
        assert_eq!(
            service.delete_entry(
                &path,
                "prod",
                Some(selected.block_index),
                Some(&selected.file_version)
            ),
            Err(CONFIG_CHANGED.into())
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), external);
    }

    #[test]
    fn overwrite_requires_the_confirmed_path_and_fresh_file_version() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        let other = dir.path().join("another config");
        let original = "Host prod\n  User old\n";
        fs::write(&path, original).unwrap();
        fs::write(&other, original).unwrap();
        let service = SshConfigService::default();
        let conflict = service.upsert_entry(&path, input("prod")).unwrap();
        assert!(matches!(conflict.status, SshConfigUpsertStatus::Conflict));
        let mut overwrite = input("prod");
        overwrite.overwrite_existing = Some(true);
        let result = service.upsert_entry(&path, overwrite.clone()).unwrap();
        assert!(matches!(
            result.status,
            SshConfigUpsertStatus::VersionChanged
        ));
        overwrite.expected_path = Some(conflict.effective_path);
        overwrite.expected_file_version = Some(conflict.file_version);
        let result = service.upsert_entry(&other, overwrite.clone()).unwrap();
        assert!(matches!(
            result.status,
            SshConfigUpsertStatus::VersionChanged
        ));
        assert_eq!(fs::read_to_string(&other).unwrap(), original);

        // Change the same-length content on disk while the confirmation is open.
        let external = "Host prod\n  User new\n";
        fs::write(&path, external).unwrap();
        let result = service.upsert_entry(&path, overwrite).unwrap();
        assert!(matches!(
            result.status,
            SshConfigUpsertStatus::VersionChanged
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), external);
        let fresh = service.upsert_entry(&path, input("prod")).unwrap();
        assert!(matches!(fresh.status, SshConfigUpsertStatus::Conflict));
        assert_eq!(fresh.file_version, result.file_version);
        assert_eq!(fresh.existing_entry.unwrap().user.as_deref(), Some("new"));
    }

    #[test]
    fn commit_rechecks_the_snapshot_before_replacing_the_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        fs::write(&path, "Host prod\n  User old\n").unwrap();
        let snapshot = Snapshot::read(&path).unwrap();
        let external = "Host prod\n  User external\n";
        fs::write(&path, external).unwrap();
        assert!(!snapshot
            .write(&path, "Host prod\n  User nexterm\n")
            .unwrap());
        assert_eq!(fs::read_to_string(&path).unwrap(), external);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn clears_optional_fields_and_preserves_inline_comments_and_secondary_identity() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        fs::write(&path, "Host dev\n  User old # note\n  User duplicate\n  IdentityFile first\n  IdentityFile second\n").unwrap();
        let mut update = input("dev");
        update.original_host = Some("dev".into());
        update.user = Some(" ".into());
        update.identity_file = None;
        let result = SshConfigService::default()
            .upsert_entry(&path, update)
            .unwrap()
            .entry
            .unwrap();
        assert!(result.user.is_none());
        assert_eq!(result.identity_file.as_deref(), Some("second"));
        let saved = fs::read_to_string(&path).unwrap();
        assert!(saved.contains("  # note\n"));
        assert!(saved.contains("  IdentityFile second\n"));
        assert!(!saved.contains("IdentityFile first"));
    }

    #[test]
    fn preserves_each_line_ending_when_adding_directives() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        let original =
            "\u{feff}# Mixed endings\nHost dev\r\n\tForwardAgent yes\r\n\nHost keep\n  User keep";
        fs::write(&path, original).unwrap();
        let mut update = input("dev");
        update.original_host = Some("dev".into());
        SshConfigService::default()
            .upsert_entry(&path, update)
            .unwrap();
        let saved = fs::read_to_string(&path).unwrap();
        assert_eq!(saved, original.replace(
            "\tForwardAgent yes\r\n",
            "\tForwardAgent yes\r\n\tHostName dev.example.test\r\n\tUser dev\r\n\tPort 2202\r\n\tIdentityFile \"C:\\SSH Keys\\id_dev\"\r\n"
        ));
    }

    #[test]
    fn deletes_only_the_target_and_following_blank_lines() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        let original = "# top\r\nHost drop\r\n  # inside\r\n  User alex\r\n\r\n# keep this\r\nHost keep\r\n  User dev\r\nMatch all\r\n  Port 22\r\nHost drop *\r\n  User other";
        fs::write(&path, original).unwrap();
        let service = SshConfigService::default();
        service.delete_entry(&path, "drop", None, None).unwrap();
        let expected = original.replace("Host drop\r\n  # inside\r\n  User alex\r\n\r\n", "");
        assert_eq!(fs::read_to_string(&path).unwrap(), expected);
        service.delete_entry(&path, "drop", None, None).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), expected);
    }

    #[test]
    fn creates_missing_directories_and_reports_path_information() {
        let dir = tempdir().unwrap();
        let path = dir.path().join(".ssh").join("nested").join("config");
        let service = SshConfigService::default();
        assert!(service.list_entries(&path).unwrap().is_empty());
        service.delete_entry(&path, "missing", None, None).unwrap();
        assert!(!path.exists());
        let custom = path.to_str();
        let info = service.resolve_path(custom).unwrap();
        assert!(info.is_custom);
        assert!(!info.exists);
        assert_eq!(info.effective_path, path.to_string_lossy());
        let default = service.resolve_path(Some("  ")).unwrap();
        assert!(!default.is_custom);
        assert_eq!(default.effective_path, default.default_path);
        assert_eq!(
            default.default_path,
            dirs::home_dir()
                .unwrap()
                .join(".ssh")
                .join("config")
                .to_string_lossy()
        );
        let mut save = input("new");
        save.preserve_port = Some(true);
        save.expected_path = Some(info.effective_path);
        assert!(service
            .upsert_entry(&path, save)
            .unwrap()
            .entry
            .unwrap()
            .port
            .is_none());
        assert!(service.resolve_path(custom).unwrap().exists);
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn inserts_an_explicit_alias_before_defaults_and_rejects_invalid_values() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        let original = "# defaults\nHost *\n  User global\n";
        fs::write(&path, original).unwrap();
        let service = SshConfigService::default();
        for host in ["", " two", "a b", "*", "bad?", "!bad", "a\nHost b"] {
            assert!(service.upsert_entry(&path, input(host)).is_err());
        }
        let mut invalid = input("dev");
        invalid.user = Some("dev\nPort 2000".into());
        assert!(service.upsert_entry(&path, invalid).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);

        let mut valid = input("dev");
        valid.identity_file = Some("~/.ssh/a \"quoted\" key\\".into());
        let saved = service
            .upsert_entry(&path, valid.clone())
            .unwrap()
            .entry
            .unwrap();
        assert_eq!(saved.identity_file, valid.identity_file);
        let contents = fs::read_to_string(&path).unwrap();
        assert!(contents.starts_with("Host dev\n"));
        assert!(contents.ends_with(original));
    }
}
