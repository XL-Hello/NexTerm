use crate::models::{
    QuickCommandEnvType, QuickCommandScope, QuickCommandsExportCommand, QuickCommandsExportFile,
    QuickCommandsExportGroup,
};
use serde_json::Value;

pub const DEFAULT_QUICK_COMMAND_GROUP_ID: &str = "default-global-group";
pub const DEFAULT_QUICK_COMMAND_GROUP_NAME: &str = "默认分组";

pub fn parse_env_type(val: Option<&Value>) -> Option<QuickCommandEnvType> {
    match val.and_then(|v| v.as_str()) {
        Some("all") => Some(QuickCommandEnvType::All),
        Some("ssh") => Some(QuickCommandEnvType::Ssh),
        Some("local") => Some(QuickCommandEnvType::Local),
        Some("wsl") => Some(QuickCommandEnvType::Wsl),
        Some("adb") => Some(QuickCommandEnvType::Adb),
        _ => None,
    }
}

pub fn validate_quick_commands_export_file(raw: &Value) -> Result<QuickCommandsExportFile, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "导入文件格式无效：根节点必须为 JSON 对象".to_string())?;

    let schema_ver = obj.get("schemaVersion").and_then(|v| v.as_u64());
    if schema_ver != Some(1) {
        return Err(format!(
            "不支持的快捷命令文件版本（schemaVersion={}）",
            obj.get("schemaVersion")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "undefined".to_string())
        ));
    }

    let groups_val = obj
        .get("groups")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "导入文件缺少合法的 groups 数组".to_string())?;

    let mut sanitized_groups = Vec::new();
    for g in groups_val {
        let g_obj = g
            .as_object()
            .ok_or_else(|| "导入文件包含无效的分组结构".to_string())?;
        let name = g_obj
            .get("name")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if name.is_empty() {
            return Err("导入文件存在空名称的分组".to_string());
        }
        let scope = match g_obj.get("scope").and_then(|v| v.as_str()) {
            Some("server") => QuickCommandScope::Server,
            _ => QuickCommandScope::Global,
        };
        let env_type = parse_env_type(g_obj.get("envType")).or(Some(QuickCommandEnvType::All));

        let cmds_val = g_obj
            .get("commands")
            .and_then(|v| v.as_array())
            .ok_or_else(|| format!("分组「{}」缺少 commands 数组", name))?;

        let mut commands = Vec::new();
        for c in cmds_val {
            let c_obj = c
                .as_object()
                .ok_or_else(|| format!("分组「{}」包含无效的命令项", name))?;
            let c_name = c_obj
                .get("name")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let c_cmd = c_obj
                .get("command")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if c_name.is_empty() || c_cmd.trim().is_empty() {
                continue;
            }
            let command_env = parse_env_type(c_obj.get("envType"));
            let description = c_obj
                .get("description")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            commands.push(QuickCommandsExportCommand {
                name: c_name,
                command: c_cmd,
                confirm_before_run: c_obj
                    .get("confirmBeforeRun")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                description,
                env_type: command_env,
            });
        }

        sanitized_groups.push(QuickCommandsExportGroup {
            name,
            scope,
            env_type,
            commands,
        });
    }

    Ok(QuickCommandsExportFile {
        schema_version: 1,
        app: "NexTerm".to_string(),
        app_version: obj
            .get("appVersion")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        exported_at: obj
            .get("exportedAt")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
        groups: sanitized_groups,
    })
}
