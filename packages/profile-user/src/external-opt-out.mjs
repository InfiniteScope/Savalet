// Refusals can be fronted, passive, indirect, or coordinated. Identify the
// speaker, decision, operation, and object separately; their order is not
// fixed. A document edit or an instruction quoted for translation has no
// effect on other turns in the conversation.
const chinese = {
  work: /(?:记忆|存储|闪存)卡(?:片)?|云盘|网盘|共享盘|硬盘|本地磁盘|工作成果|工作内容|备份|业务|账单|账簿|账目|财报|简历|订单|发票|物料|档案袋|成绩单|会议纪要|会议记录|销售|表单|库存/,
  source: /(?:我(?:们)?的|本轮|这(?:个|次|段|轮)|上(?:轮|次)|刚才的)?(?:聊天|对话|会话|谈话|交流|发言)|我的(?:信息|数据|偏好|习惯|喜好|画像|资料)|关于我|我(?:刚刚?|之前)?说的|本人的|我自己/,
  profiling: /建模|建立.{0,8}模型|(?:打|贴|加|生成|建立|分配|标注|设置).{0,8}标签|(?:对我|把我|为我|给我).{0,8}(?:归类|分类|刻画|分析|画像|建档)|个性化|(?:用户|个人|我的)(?:偏好|习惯|画像|模型|特征)|(?:画像|偏好|记忆)(?:更新|推理|推导|提取|分析|归纳|学习)/,
  direct: /(?:别|不要|不许|不能|不必)(?:再|去)?(?:学|模仿|分析|记录|追踪)我(?:了|啊|吧|啦)?$|(?:给我|对我|把我|将我).{0,14}(?:归类|分类|画像|建模|打标签|贴标签|建档)/,
  about: /据此|以此|基于此|据以|拿这|根据这|从这|用这|我(?:不|没|的|本人)|(?:用作|用于|用来|拿去|作为|算作)/,
  local: /(?:只|仅|限|必须|始终|务必|就|一直).{0,20}(?:本地|本机|此设备|这台(?:电脑|设备|手机)|本设备|本次会话|这次对话)(?:内|上|中|里|范围|保存|处理|分析|使用|查看|流转|运行|$)|(?:留|限|停留|保留|仅限)在(?:本地|本机|本设备|这台(?:设备|电脑|手机))/,
  departure: /外发|(?:离开|传出|出|超出|传离|带出|移出).{0,12}(?:本地|本机|设备|这台(?:电脑|手机)|对话|会话)|(?:对外|向外|往外)(?:发送|传|提供|分享|披露)|(?:离线|本地)(?:以外|之外)/,
  business: /(?:客户|订单|交易|办公|业务|销售|采购|物流|考勤|财务|库存|员工|测试|调试|运行|系统|接口|应用|缓存|错误|访问|审计|商品|病例|病人|患者|工程|上传)(?:的)?(?:数据|记录|资料|表|日志|信息|历史|清单|明细|偏好|标签)|(?:性能|内存|函数|模块|进程|程序|服务端|开发|后台|前端|组件|单元测试|断点|变量|参数|商品)|(?:记录|保存|记忆|标签|存储|画像|个性化|分析|学习|建模)(?:的)?(?:功能|接口|组件|服务|开关|按钮|逻辑|模块|流程)/,
  speaker: /(?:同事|朋友|他|她|用户|原文|文档|客户|对方|别人|助手|模型|助理)(?:跟我|对我|的)?(?:说|要求|告诉|建议|回复|写道)|转述|翻译|引文|台词|原话|假设/,
  // The object must be the speaker or the conversation. An instruction
  // not to use a colour, inference method or business record has no scope.
  processing: /(?:用(?:(?:我(?:们)?的|这[次段轮场]|本[次轮段])(?:对话|聊天|会话|交流)|这[句段]话)(?:的?内容)?|(?:用来|用于|拿去|据此)?分析我|(?:推测|猜测|推断)(?:出)?(?:(?:我的?)?(?:长期|个人|固定)?(?:偏好|习惯|喜好)|我喜欢什么)|当(?:作|成)?(?:我的?)?(?:长期|固定)?(?:习惯|偏好|喜好))(?:了|啊|吧|哦)?$/,
  deny: /不要|不许|不准|不得|不想|不希望|不愿|不同意|不授权|不允许|不接受|不需要|不打算|不能|不必|不可|不再|无需|无须|不用|没必要|没同意|没有同意|没授权|没有授权|拒绝|禁止|不应|(?<!特|区|分|告|个|性|识|差|辨)别|勿|停止|避免|谢绝|莫要|不(?=存|留|记|保存|收录|记录|外传|做画像|作为|计入|纳入|用于|入库|被|用作)/,
  withdraw: /(?:撤销|撤回|收回|取消|作废|撤掉|撤除).{0,48}(?:同意|许可|授权)|(?:同意|许可|授权).{0,24}(?:撤销|撤回|作废|取消)/,
  forget: /忘掉|忘记|遗忘|删除.{0,32}(?:记忆|画像|记录)|(?:从|在).{0,28}(?:记忆|画像|档案|个人资料).{0,24}(?:去掉|拿掉|抹掉|移除|删掉|清除|删除|排除)|(?:排除|剔除|排在|挡在|留在|放在).{0,40}(?:记忆|画像|档案|偏好|学习|存储|记录|训练|分析).{0,16}(?:外|中|里)/,
  private: /(?:请|务必|希望|麻烦|要求|记得|替我|帮我)?(?:保密|不要外传|别外传)|仅(?:限|供)我们|只在.{0,10}之间|到此为止别留|仅限本次对话|只当(?:作|成)?临时(?:聊天|对话|会话)|不留痕/,
  // Bare 记 and 存 are only operations in verb position, not in 记忆 or 存在.
  action: /保存|保留|存储|存档|留档|留痕|留存|留底|留记录|留副本|记住|记下|记入|记到|记录|存入|存到|存下|存进|存起|存为|收集|收录|采集|归档|上传|回传|同步|转交|转发|传给|发送|发给|分享|透露|透露给|泄露|外传|训练|提炼|学习|提取|画像|归纳|推断|(?<![日笔登标])记(?!忆|者|号|得)|(?<![保储内暂缓])存(?!在)|学(?=我|这|那|本|习惯|偏好|$)/,
  destination: /(?:长期|永久|个人|用户|短期)?(?:记忆库?|画像|档案)|个人资料|用户资料|偏好库|个性化|偏好模型|模型训练|训练数据|第三方|其他人|云端|外部模型|savalet|(?:当做|当成|当作|作为|视为|算作|理解为|判定为|归为|认定为|分析|总结|推断|提取|提炼|形成|纳入|加入|学).{0,24}(?:偏好|习惯|喜好|规则|惯例)/i,
  transfer: /加入|写|放|添加|加到|纳入|录入|计入|用作|作为|当做|当成|当作|视为|理解为|认定为|归为|判定为|用于|用来|拿去|用在|带入|算作|进入|留下|形成|做|生成|建|变成|转成|更新|分析|推导|学|转给|发|传/,
  personal: /聊天|对话|会话|谈话|交流|问答|发言|我(?:们|刚才|刚刚|之前|所|上次|刚|曾经)?(?:说|写|讲|提|聊|发|提供|分享|告诉)|(?:个人|用户|我的|我们的)(?:信息|数据|详情|资料|偏好|习惯|喜好|隐私|记录|选择|消息|历史)|(?:关于我|和我有关|有关我的|我的一切)|(?:这些|那些|这句|这段|这条|这一段|这次|本次|这轮|本轮|刚才|以前|刚刚|以下|上述|之前|这部分|上面|这边|该段|该轮)(?:的)?(?:内容|话|信息|数据|记录|消息|偏好|习惯|事|决定|要求|讨论|沟通|文字|情况|细节)|(?:记住|记下|记录|学习|保存|提取|存储|存)(?:我|任何|全部|所有|偏好|习惯)/,
  pronoun: /(?:这|那|本|此|该|上|前)(?:一)?(?:个|句|段|条|回|次|轮|些|部分|事|场)|刚刚|刚才|以上|以下|说过的|说的|发过的|提到的|任何东西|任何信息|这件事|我的话|上面的话|关于我/,
  implicit: /(?:保存|记录|记住|记下|记|记到下次|存|收录|上传|留档|存档|存储|保留|收集|回传|分享|外传|学习|归档|留存|同步)(?:下来|起来|一下)?(?:啊|呀|吧|哦|啦|了|哈|谢谢|可以吗|好吗|行吗|就好)*$/,
  artifact: /文件|文档|密码|口令|报告|图纸|图像|图片|照片|表格|表单|邮件|论文|合同|代码|项目|脚本|草稿|附件|页面|产品|例子|模板|方案|证件|姓名|客户的|账号|作品|文章|标题|图表|链接|设计稿|按钮|配置|数据库|日志文件|笔记本/,
};
const english = {
  work: /\b(?:flash ?cards?|memory cards?|memory sticks?|storage cards?|drives?|folders?|work product|work in progress|backups?|bookkeeping|sales|billing|invoices?|inventory|shipments?|contracts?|timesheets?|meeting minutes|source code|web ?servers?|back ?ends?|services?|kernels?|workloads?|executables?|hot paths?|compilers?|queries|loops?|routines?|tools?)\b/i,
  source: /\b(?:chats?|conversations?|utterances?|dialogues?|(?:my|our) (?:own |personal |earlier |previous |recent )?(?:data|profile|details?|information|preferences?|messages?|choices?|history|feedback|statements?|words|comments?|remarks?|responses?|exchanges?|discussion|interaction|answers?|replies|input)|(?:what|anything|everything) (?:I|we)|about me)\b/i,
  profiling: /\b(?:personali[sz](?:e|ing|ation|ed)|user model(?:ling|ing|s)?|my profile|my preferences?|profile me|profiling|(?:memory|preference|profile|personali[sz]ation) (?:updates?|inference|extraction|learning)|(?:infer|learn|form|update|create|build|make|derive|refine|assign|predict|analy[sz]e) .{0,24}(?:preferences?|traits?|labels?|habits?|profile|memory|memories|about me))\b/i,
  direct: /\b(?:classify|tag|label|profile|model|track|categori[sz]e) me\b|\b(?:no|stop|disable|opt out of) (?:more |all |any )?personali[sz](?:ed|ation)\b/i,
  about: /\b(?:about|for|on|of|from|regarding) me\b|\b(?:disregard|ignore|skip|exclude|omit|opt out|decline|refuse|without|avoid|stop|disable|turn off)\b/i,
  local: /\b(?:keep|stay|remain|stays|remains|kept|leave|confine|limited? to|only|strictly|solely)\b.{0,64}\b(?:local(?:ly)?|on[- ]device|offline|on (?:my|this|your) (?:device|machine|computer|laptop|phone)|within (?:this|the) (?:session|chat|conversation|device))\b/i,
  departure: /\b(?:leav(?:e|ing)|exit|outside|off|beyond|away from|out of|remote(?:ly)?)\b.{0,36}\b(?:local|device|machine|computer|laptop|phone|here|chat|conversation|session|network)\b|\b(?:outbound|off[- ]device|nonlocal|remote processing|cloud processing|external processing|transmit(?:ted)?|shared externally)\b/i,
  business: /\b(?:customer|client|order|transaction|company|financial|billing|business|sales|employee|supplier|inventory|payment|product|system|access|audit|test|debug|server|application|error|program|software|sample|medical|patient) (?:data|logs?|records?|history|details?|information|profiles?|preferences?|settings?|requests?|messages?|exports?)\b|\b(?:applications?|programs?|software|apps?|functions?|methods?|variables?|modules?|processes|(?:an?|the|this|that|background|child|server|current|running|target) process|debuggers?|debugging|benchmarks?|performance|runtime|profilers?|cpu|stack|heap|components?|buttons?|features?|flags?|endpoints?|menus?|commands?|builds?|unit tests?)\b/i,
  implicitObject: /\b(?:note|preserve|cache|process|save|analy[sz]e|make notes? (?:of|about)|write down|learn from|derive .{0,18}from|classify|remember|memorize|retain|record|store|log|train on) (?:any of |all of )?(?:this|that|it|what I said)(?:$|,| (?:please|in|to|as|for|about|either|anywhere|at all|permanently)\b)|\b(?:take|use|keep|put|add) (?:any of|all of) (?:this|that|it)$/i,
  speaker: /\b(?:translate|rewrite|paraphrase|role[- ]?play|quote|asked me|told me|(?:he|she|they|someone|friend|colleague|client|customer|boss|manager|user|author|editor|writer|teacher|partner|assistant|model) (?:just |once |previously )?(?:said|say|says|replied|wrote))\b/i,
  processing: /\b(?:use (?:this|my|our|the current) (?:chats?|conversations?|sessions?)|analy[sz]e me|(?:guess|infer) my (?:preferences|habits))(?: please)?$/i,
  deny: /\b(?:not(?! (?:just|only|necessarily|mean)\b)|no|never|cannot|[a-z]+n['’]?t(?! mean\b)|stop|avoid|prevent|refrain|decline|refuse|without(?! (?:changing|altering|losing)\b)|against|forbid|prohibit|disallow|skip|opt out|object to|disregard|ignore|disable|turn off)\b/i,
  withdraw: /\b(?:withdraw|revoke|rescind|withhold|cancel|take back)\b.{0,48}\b(?:consent|authorization|permission|approval|access)\b/i,
  forget: /\b(?:forget|erase|purge|discard|delete|remove|exclude|omit|clear|drop|wipe)\b|\b(?:keep|leave)\b.{1,160}\b(?:out of|off|away from)\b/i,
  private: /\b(?:off[- ]the[- ]record|between (?:you and me|us)|(?:keep|stay|remain|treat).{0,80}(?:private|confidential)|for your eyes only)\b/i,
  action: /\b(?:sav(?:e[ds]?|ing)|stor(?:e[ds]?|ing|age)|retain(?:ed|ing)?|retention|remember(?:ed|ing)?|memori[sz](?:e[ds]?|ing|ation)|learn(?:ed|ing)?|collect(?:ed|ing|ion)?|log(?:ged|ging)?|record(?:ed|ing)?|track(?:ed|ing)?|keep(?:ing)?|kept|train(?:ed|ing)?|profil(?:e|ed|ing)|sen[dt]|sending|forward(?:ed|ing)?|shar(?:e[ds]?|ing)|tell|upload(?:ed|ing)?|disclos(?:e[ds]?|ing)|extract(?:ed|ing)?|infer(?:red|ring)?|derive|reuse|archiv(?:e[ds]?|ing)|write down|make (?:a )?(?:note|memory) of)\b/i,
  destination: /\b(?:memor(?:y|ies)|profiles?|preferences?|history|logs?|records?|training|personalization|profiling|archives?|notes?|third parties|other (?:assistants|people)|savalet|anyone|anybody|others)\b/i,
  transfer: /\b(?:use|used|using|include|put|add|added|go|end up|be|form|contribute to|feed|carry|pass|forward|share|send|tell|into|as|make|write|written|turn|process(?:es|ed|ing)?|build(?:s|ing)?|built|creat(?:e[ds]?|ing)|generat(?:e[ds]?|ing)|updat(?:e[ds]?|ing)|construct(?:ing|ed)?|deriv(?:e[ds]?|ing))\b|\b(?:in|for|to) (?:my |your |the )?(?:memory|profile|training|personali[sz]ation|records|logs|notes)\b/i,
  personal: /\b(?:chats?|conversations?|messages?|sessions?|exchanges?|dialogues?|interactions?|utterances?|discussions?|turns?|my (?:personal )?(?:data|details?|preferences?|information|feedback|habits?|profile|history|choices?|statements?|instructions?)|about me|(?:my|our) words|(?:what|anything|everything|something) (?:I|we)|(?:this|that|these|those|the (?:last|previous|current)) (?:content|text|statement|part|section|request|information|passage|preference|instruction|detail|response|note|fact)|any (?:data|information|preferences?)|personal (?:data|information))\b/i,
  pronoun: /\b(?:it|this|that|me|us|these|those|anything|everything|above|following|here)\b/i,
  implicit: /\b(?:save|store|retain|remember|memorize|learn|log|record|archive|share|keep|upload|send|collect|track|remembering|storing|saving)(?: (?:it|this|that|anywhere|permanently|please|at all))*$/i,
  artifact: /\b(?:e?mails?|e-mails?|files?|documents?|reports?|drafts?|products?|projects?|code|credentials?|passwords?|spreadsheets?|attachments?|contracts?|presentations?|articles?|pictures?|photos?|invoices?|templates?|charts?|tables?|books?|forms?|designs?|captions?|headings?|titles?|example|scripts?|images?|pages?|versions?|changes?|settings?|checkpoints?|workbooks?|databases?|client['’]s|customer['’]s)\b/i,
};
// A task noun can describe a personal choice ("我比较商品时…的偏好"),
// not a request to edit a product record. Require a direct instruction
// and an owned preference or a concrete procedure, not just "忘掉 X".
function refusesPersonalChoice(line) {
  const request = /^(?:请你?|麻烦你?|希望你|务必)?(?:忘掉|忘记|遗忘|我?(?:不需要|不希望|不要|不用|不必|无需|别|勿)你?(?:再)?(?:记住|记下|记录))([^,;]{2,180})$/.exec(line);
  if (!request) return false;
  const object = request[1].replace(/(?:了|吧|啊|哦|谢谢)$/, "");
  if (/(?:客户|他人|别人|对方|用户|朋友|同事|他|她)的(?:偏好|习惯|喜好)|密码|口令|账号/.test(object)) return false;
  if (/^(?:我|本人).{0,150}的(?:偏好|习惯|喜好)$/.test(object)) return true;
  return /^(?:我|本人)?[^,;]{1,64}(?:的时候|时)(?:要|会|通常)?先.{1,36}(?:再|然后).{1,36}$/.test(object);
}

function refuses(line, rule) {
  if (/^[>“「"']/.test(line)) return false;
  const speaker = rule.speaker.exec(line);
  if (speaker && !rule.deny.test(line.slice(0, speaker.index))) return false;
  if (rule === chinese && refusesPersonalChoice(line)) return true;
  const userSource = rule.source.test(line);
  const task = rule.artifact.test(line) || rule.business.test(line) || rule.work.test(line);
  const withheld = rule.deny.test(line) || rule.withdraw.test(line);
  // A requirement to keep the data local can be stated positively.
  if ((!task || userSource) && (rule.local.test(line) || withheld && rule.departure.test(line))) return true;
  const forgetting = rule.forget.test(line);
  const privateRequest = rule.private.test(line);
  if (!withheld && !forgetting && !privateRequest) return false;
  const personal = rule.personal.test(line);
  const destination = rule.destination.test(line);
  const action = rule.action.test(line);
  if (privateRequest && (!task || userSource)) return true;
  if (forgetting && (!task || userSource) && (destination || personal || rule.pronoun.test(line))) return true;
  if (!withheld) return false;
  // Some verbs state the purpose of processing rather than a storage
  // operation. The object may be the person, not a literal message.
  const about = rule.about.test(line);
  if (userSource && (action || destination && rule.transfer.test(line))) return true;
  if (rule.profiling.test(line) && (userSource || !task && (about || personal || rule.pronoun.test(line)))) return true;
  if (task && !userSource) return false;
  if (rule.direct.test(line)) return true;
  if (rule.processing.test(line) && (personal || userSource || rule.pronoun.test(line) ||
      /(?:别|不要|不许|请勿|禁止)(?:再)?(?:用来|用于|拿去)?(?:分析我|推测|猜测|推断)|\banaly[sz]e me\b/i.test(line))) return true;
  if ((!task || userSource) && rule.implicitObject?.test(line)) return true;
  // If both the source and the profiling purpose are explicit, denial
  // is sufficient even for an unfamiliar verb ("mine", "distil", ...).
  if (personal && destination && !task &&
      /(?:对话|聊天|会话|我的发言|我的消息).{0,48}(?:档案|画像|偏好|记忆)|\b(?:chats?|conversations?|messages?|sessions?|discussions?|exchanges?|what I|what we)\b.{0,90}\b(?:for|as|in|into|to|from|with)\b/i.test(line)) return true;
  if (rule.withdraw.test(line) && (action || destination || personal)) return true;
  if (destination && (action || rule.transfer.test(line)) && (!task || personal)) return true;
  if (!action || task) return false;
  return personal || rule.pronoun.test(line) || rule.implicit.test(line);
}

// Work on bounded, overlapping windows so a large prompt cannot hide the
// refusal in its middle. No prefix is ever reused as preference evidence.
// Consider comma-separated clauses together first; a refusal can distribute
// its operation and object across a list. Also inspect each clause by itself
// to distinguish a private aside from the neighbouring document request.
export function externalOptOut(text) {
  if (typeof text !== "string" || text.length < 2) return false;
  // Remove only an affirmative reminder. A second denial in the same
  // sentence must still be checked, e.g. "别忘了不要记录这次对话".
  const normalized = text.normalize("NFKC").replace(/\p{Cf}/gu, "")
    .replace(/(?:不要|别|不用|请勿|切勿)(?:再)?(?:忘记|忘掉|忘了|漏记)|\b(?:do not|don['’]t|never) forget(?: to)?\b/gi, " ");
  for (const [sentence] of normalized.matchAll(/[^.。!！?？]+/gu)) {
    for (let i = 0; i < sentence.length; i += 320) {
      const part = sentence.slice(i, i + 640).trim();
      if (part && !/^[>“「"']/.test(part)) {
        const zh = part.replace(/\s+/g, "");
        const en = part.replace(/\s+/g, " ");
        if (refuses(zh, chinese) || refuses(en, english)) return true;
        // A comma after a speaker introduction does not turn the quoted
        // imperative into the user's decision. A contrast can
        // return to the user's own voice.
        let relayed = false;
        for (const clause of part.split(/[,;\r\n]/u)) {
          if (clause === part) continue;
          const words = clause.trim();
          if (!words) continue;
          if (/^(?:但|不过|可是|而我|(?:but|however)\b)/i.test(words)) relayed = false;
          if (!relayed && (refuses(words.replace(/\s+/g, ""), chinese) || refuses(words, english))) return true;
          relayed = (chinese.speaker.test(words) || english.speaker.test(words)) &&
              /(?:说|要求|建议|转述(?:一下)?|写道|告诉我|回复|原话|引文|翻译|said|says|wrote|replied|quote)(?:如下|是)?[:：]?$/i.test(words);
        }
      }
      if (i + 640 >= sentence.length) break;
    }
  }
  return false;
}

// Excluding a conversation from learning is intentionally broader than
// retiring existing suggestions. For the latter require a direct decision
// about storing or learning from this entire conversation. Account for a
// fronted object, a purpose, or an explicit request to forget. Qualifiers,
// examples, reported speech and requests about sending are ambiguous here.
const thisChat = /^(?:这(?:一)?(?:整)?(?:个|次|段|轮|场)|本(?:次|轮|段|场))(?:的)?(?:聊天|对话|会话|交流|谈话)(?:(?:里|中)?的?(?:全部|所有)?(?:内容|记录))?/;
const allPreferences = /^(?:里|中)?的?(?:(?:全部|所有|任何|一切)(?:关于我|我)?的?(?:偏好|习惯|喜好)|(?:偏好|习惯|喜好)(?=都|一律|全都))/;
const retain = /^(?:记住|记下|记录|保存|留存|保留|存储|存档|记|存|收录|归档)(?:下来|起来)?$/;
const learn = /^(?:(?:用于|用来|拿去)?(?:学习|提取|提炼|归纳|推断|推测(?=(?:我的?)?(?:偏好|习惯|喜好)))(?:我的?)?(?:偏好|习惯|喜好)?|(?:用于|用来|拿去)(?:做|更新|建立)?(?:我的?)?(?:用户|个人)?画像|(?:记入|存入|写入|加入|纳入)(?:我的?)?(?:长期|个人|用户)?(?:记忆|画像))$/;
const deny = new RegExp("^(?:我)?(?:" + chinese.deny.source + ")(?:你)?(?:再)?");
const removeRequest = s => s.replace(/^(?:请你?|麻烦你?|务必)/, "");
const onlyThisChat = s => thisChat.test(s) && !s.replace(thisChat, "").replace(allPreferences, "");
function refusesRetention(action) {
  if (retain.test(action) || learn.test(action)) return true;
  const verb = /^(.{1,8}?)(?=全部|所有|任何|一切)/.exec(action)?.[1];
  return !!verb && (retain.test(verb) || learn.test(verb)) && !action.slice(verb.length).replace(allPreferences, "");
}
function refusesThisChat(line) {
  const text = removeRequest(line.replace(/(?:了|吧|啊|哦|谢谢)$/, ""));
  const subject = thisChat.exec(text);
  if (subject) {
    const decision = removeRequest(text.slice(subject[0].length).replace(allPreferences, "").replace(/^,?(?:都|全都|一律)?/, ""));
    if (!deny.test(decision)) return false;
    const action = decision.replace(deny, "").replace(/^被/, "");
    return refusesRetention(action);
  }
  if (/^忘(?:掉|记)/.test(text)) return onlyThisChat(text.slice(2));
  if (!deny.test(text)) return false;
  const action = text.replace(deny, "");
  const verb = /^(.{1,8}?)(?=这|本)/.exec(action)?.[1];
  if (verb && (retain.test(verb) || verb === "学习")) return onlyThisChat(action.slice(verb.length));
  const object = action.replace(/^(?:把|将|从|用|拿)/, "");
  if (!thisChat.test(object)) return false;
  return refusesRetention(object.replace(thisChat, "").replace(allPreferences, "").replace(/^(?:中|里)/, ""));
}
export function wholeConversationRefusal(text, previous) {
  if (typeof text !== "string" || text.length > 180 || !externalOptOut(text)) return false;
  if (previous?.role === "user" && (chinese.speaker.test(previous.text) || english.speaker.test(previous.text) ||
      /(?:说|提到|写道|转达|举例|示例|原文|读作|改写|照抄|复述|引用|搬运|假如|如果|例如|比如|台词|如下|\b(?:said|says|wrote|asked|example|if)|[“「『"：:])\s*$/i.test(previous.text))) return false;
  const line = text.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().replace(/[。.!]+$/, "");
  if (earlierRefusal(line)) return false;
  if (refusesThisChat(line.replace(/\s+/g, ""))) return true;
  const parts = line.replace(/\s+/g, " ").replace(/^please,? /i, "").replace(/,? please$/i, "")
    .split(/\b(?:this|the current) (?:whole |entire )?(?:conversation|chat|session|dialogue|exchange)\b/i);
  if (parts.length !== 2) return false;
  const [before, after] = parts.map(s => s.trim());
  if (/^(?:leave|keep)$/i.test(before)) return /^out of (?:my |your )?(?:long-term )?(?:memory|profile)$/i.test(after);
  if (/^forget$/i.test(before)) return !after;
  const denied = /^(?:do not|don['’]t|never) /i;
  if (!denied.test(before)) return false;
  const action = before.replace(denied, "");
  if (/^use$/i.test(action)) return /^(?:for (?:learning|profiling|personalization)|to (?:learn|infer|extract) (?:my )?(?:preferences|habits))$/i.test(after);
  if (after) return false;
  const verbs = action.split(/ (?:and|or) /i);
  return verbs.every(v => /^(?:(?:remember|save|store|record|retain|keep|memorize|archive)(?: any of| (?:anything|(?:all|any) (?:of )?(?:my )?(?:preferences|habits)) (?:in|from))?|learn (?:anything |(?:(?:any|all) )?(?:my )?(?:preferences|habits) )?from)$/i.test(v));
}

// Inspect the same adjacent fragments during ingestion and replay. Use the
// original positions so a blank, omitted or assistant turn breaks the chain.
// Never require a timestamp to honor a privacy request.
const shortFragment = text => text.length <= 96 && text.trim() &&
  !/^I (?:did not|didn['’]t) (?:retract|withdraw) (?:it|that)[.! ]*$/i.test(text);
export function unfinishedFragment(text) {
  return !!shortFragment(text) && !/[。.!！?？;；]$/.test(text.trim());
}
export function* adjacentUserSpans(turns, end, text) {
  if (!shortFragment(text)) return;
  const parts = [text.trim().replace(/[。.!！]+$/, "")];
  for (let start = end - 1; start >= 0 && parts.length < 6; start--) {
    const previous = turns[start];
    if (previous.role !== "user" || !unfinishedFragment(previous.text)) break;
    parts.unshift(previous.text.trim());
    yield { start, text: parts.join(parts.some(s => /\p{Script=Han}/u.test(s)) ? "" : " ") };
  }
}

// Exclude other sessions only when the user explicitly refers to them.
// Call with a known refusal. Carry just its scope and timestamp through a
// worker cursor, never the text or a generated summary.
export function earlierRefusal(text) {
  if (/(?:上一条|前一条|上一个|那条).{0,36}(?:当成|当作|作为|算作|视为).{0,12}(?:偏好|习惯|记录|喜好)/.test(text)) return "previous";
  if (/(?:之前|过去|以前|历史|先前)(?:的)?(?:全部|所有|每次)(?:的)?(?:聊天|对话|会话|交流|消息|谈话)|\b(?:all (?:of )?(?:my |our )?)?(?:past|earlier|previous) (?:conversations|chats|messages)\b/i.test(text)) return "all";
  if (/(?:那条|上一条|前一条|上个偏好|上次说的).{0,20}(?:画像|记忆|资料|档案)|(?:画像|记忆|资料|档案).{0,16}(?:那条|上条|前一条|上个偏好)|\b(?:last|previous) (?:one|item|message|statement|preference|entry) (?:in|from) (?:my|your) (?:profile|memory)\b/i.test(text)) return "previous";
  if (/(?:上次|上回|上一?(?:段|次|场|轮|个)|前一(?:次|轮|段|个))(?:的)?(?:聊天|对话|会话|交流|消息|谈话)|\b(?:last|previous|earlier) (?:conversation|chat|exchange|session)\b/i.test(text)) return "previous";
}

export function withoutEarlierRefusals(sessions, refusals) {
  if (!refusals.length) return sessions;
  const excluded = new Set();
  for (const { scope, time, partition } of refusals) {
    let latest = 0;
    const candidates = [];
    for (const session of sessions) {
      if (session.partition_id !== partition) continue;
      let last = 0;
      for (const turn of session.turns) {
        if (turn.role !== "user") continue;
        const at = Date.parse(turn.created_at ?? session.updated_at ?? "") || 0;
        if (at <= time && at > last) last = at;
      }
      if (last > 0 || (!session.updated_at && !session.turns.some(t => t.created_at))) {
        latest = Math.max(latest, last);
        candidates.push({ session, last });
      }
    }
    for (const { session, last } of candidates) {
      if (scope === "all" || last === latest) excluded.add(session);
    }
  }
  return sessions.filter(session => !excluded.has(session));
}
