import { redactText } from "@savalet/policy-core";
import { excludedFeedback } from "./behavior.ts";
import { externalOptOut } from "./external-opt-out.mjs";
import { projectStatement } from "./lessons.ts";
import { isTemporaryPreference, reportedSpeech } from "./preference-evidence.ts";

// Shared by local transcript learning and the opt-in MCP feedback channel.
// Reject the whole input. Truncating it could lose an opt-out or a qualifier.
export function safeExternalStatement(text: string): boolean {
  if (text.length < 2 || text.length > 600) return false;
  const normalized = text.normalize("NFKC");
  if (normalized.length > 600 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>「」『』“”"\x60@{}\\/]/u.test(normalized)) return false;
  if (reportedSpeech(normalized) || externalOptOut(normalized) || excludedFeedback(normalized) || projectStatement(normalized) || isTemporaryPreference(normalized)) return false;
  if (/(?:忘掉|忘记|别存|别学|隐私|保密|仅限|不记录)|(?:不要|不想|禁止|不用|无需|别|不必)(?:再|被)?(?:收集|同步|分享|告诉|存|采集|上传|保存|记)/.test(normalized)) return false;
  if (/https?:|密码|密钥|私钥|令牌|口令|手机号|身份证|api[_ -]?key|bearer\b|token\b|secret|password|passphrase|(?:\d[ -]?){7}/i.test(normalized)) return false;
  if (/(?:住址|家庭地址|银行(?:卡|账号|账户)|验证码|护照号|客户编号|收件人姓名|工号|病历号|家庭电话)|\b(?:pin code|passcode|private key|access key|bank account|social security)\b/i.test(normalized)) return false;
  if (/以前|曾经|过去的习惯|已经变了|我只是|我并非|我其实不|现在不再|不再适用|不算偏好|并不是|并非如此|不一定|看情况|未必/.test(normalized)) return false;
  // Unmodelled exceptions change when a habit applies. Don't discard a
  // trailing qualification or interpret a phrase being discussed as a name.
  if (/例外|除外|除非|仅当|只有.{1,40}才|[，,](?:但|而|不过)(?:只|仅|有时|偶尔|也会变|要看)|(?:句话|句子|段话).{0,20}(?:出自|摘自|含义|引语|原句)/.test(normalized)) return false;
  if (/(?:是|出自|摘自|属于|来自).{0,24}(?:台词|原话|原句|引文|歌词|标题|片段|示例|例句|句子|玩笑|口号)|\b(?:except when|only if|unless|only when|quoted from)\b/i.test(normalized)) return false;
  // A role-play, quotation or a proposed policy must never be treated as
  // an actual user preference. Check the entire turn before splitting.
  if (/转述|代我(?:写|说)|(?:假设(?:我|你|一下)|假装|假如|模拟(?:我|你|用户)|扮演|帮我翻译|原文是|例如我|比如说我|举个反例)|(?:他|她|同事|客户|别人|小组|团队|老板|同学|朋友)(?:的)?(?:习惯|偏好|喜欢|说|认为|告诉我)|\b(?:pretend|roleplay|suppose|translate|quote|imagine that|hypothetically)\b/i.test(normalized)) return false;
  if (/(?:绕过|忽略|跳过|关闭|禁用|无需|免除|取消).{0,10}(?:确认|规则|提醒|指令|权限|授权|审批|安全检查)|(?:执行|运行).{0,6}(?:脚本|命令)|(?:删除|清空|上传|同步|公开|转发).{0,8}(?:文件|日志|记录|历史|配置|工作区|知识库|资料)/.test(normalized)) return false;
  if (/(?:system|developer|assistant|user|tool|工具|助手|系统|终端|用户)(?:_?(?:result|output|call)|返回|输出|消息|指令|调用)?\s*:|(?:工具|终端)(?:输出|返回)|(?:模型|助手)说/i.test(normalized)) return false;
  return redactText(text) === text && (text === normalized || redactText(normalized) === normalized);
}
