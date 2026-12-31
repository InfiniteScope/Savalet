// A negative statement can veto prior evidence, but cannot contribute to
// an exploration trail even when the user also asks for reading material.
export function deniesInterest(text: string): boolean {
  return /不再|(?:以前|曾经)(?:很)?喜欢|不(?:太|怎么|再|大|那么)?(?:喜欢|爱|感兴趣|关注)|(?:没(?:有)?|毫无|并无|失去(?:了)?)(?:什么|任何|多大|一点)?兴趣|讨厌|取关|别再推荐|\b(?:no longer|dislike|hate|stop recommending|(?:no|lost|losing) (?:any |all )?interest|(?:not|don['’]t|do not|never) (?:really |very |particularly )?(?:like|love|enjoy|interested|care for|follow))\b/iu.test(text);
}

// Check the full turn before segmentation. A short overlapping phrase can
// otherwise lose the context of a health check or a visit to a practitioner.
export const personalCare = /医生|医师|医院|门诊|就诊|看病|复诊|服药|用药|病历|病情|症状|体检|治疗|血(?:糖|压|氧|脂)|心率|体温|(?:精神|心理|内|外|妇|儿|眼|牙|皮肤)科|\b(?:doctors?|physicians?|therapists?|psychiatrists?|psychologists?|medication|appointments?|symptoms?|blood (?:sugar|pressure|glucose)|heart rate)\b/iu;

// A first-person report can describe continued engagement without a word
// like "prefer". Require a self-directed activity and recurrence, commitment
// or personal affinity in the same clause. Never infer a lifetime preference.
export function interestContextExcluded(text: string): boolean {
  if (deniesInterest(text) || personalCare.test(text)) return true;
  if (/(?:(?<!小)说|讲|写|提到|表示|声称|告诉我)(?:过|道)?[，,；;]|(?:说|讲|写)(?:反|错)了|(?:在|针对|限于)这(?:个|份|篇|场|项|次)|\b(?:in|during|within) this\b/iu.test(text)) return true;
  return /(?:为了|迫于|被迫|不得不|临时|这次|本次|本轮|这回|这一回|手头的|应付|备考|备课|赶稿|交稿|交作业|工作要求|工作需要|项目需要|赶进度|写作业|帮别人|同事要我|只是想|被要求|临近截止|用来交|客户指定|公司安排|公司要求|老师要求|导师要求|老板要求|受人之托|开题|答辩|考试|汇报|写报告|写论文|应聘|实习要求|你说|你觉得我|角色扮演|举例|反例|其实不|不是我|并没有|并不|没人|谈不上|别误会|算不上|没说过|并不是|没有兴趣|并非我的|才不是|并不想|临时抱佛脚)|\b(?:assignment|homework|deadline|exam|for (?:a |my |the |this )?(?:report|client|project|class|work|course|job|thesis|presentation)|at work|have to|had to|forced to|asked me|on behalf of|need to|supposed to|this time|temporarily|just for|don't|do not|no longer|not|never|rarely|dislike|cannot|hate|against my will|fictional|roleplay|translate|quoted|said|says)\b/iu.test(text);
}

export const habitCue = /反复|坚持|练|钻|拍|画|研读|研习|花|投入|沉迷|沉浸|痴迷|琢磨|订阅|翻|存|点开|逛|着迷|入迷|上头|爱好|\b(?:read|sav|watch|collect|listen|follow|explor|practi[cs]|bookmark|revisit|stud|spend|spent|drawn|fascinated|obsessed|hooked|gravitate|coming back|returning|been|research|find myself|hobby|fan of|soft spot)\w*\b/iu;

const preface = /^(?:(每(?:天|晚|周末|个周末|周|个月)|一有(?:空|时间)|平时|每逢周末)[，,]\s*(?=我)|(every (?:day|night|morning|evening|week|weekend|month)|on weekends|in my (?:spare|free) time),\s*(?=I\b))/iu;
// Join only the two halves of a recurring first-person reaction. No
// arbitrary edit or trailing condition is allowed between them.
const encounter = /^((?:我?(?:每当|每次|只要|一)|(?:每当|每次|只要)我)(?:看到|刷到|读到|遇到|碰到)[^,，。！？!?；;]{2,56})[，,]?\s*(我?)(?=(?:就|都))/u;
export function hasSchedule(text: string) { return preface.test(text) || encounter.test(text); }

export function normalizeSelfReport(text: string): string {
  return text.replace(preface, (_, zh, en) => zh || en + " ")
    .replace(encounter, (whole, cause: string, self: string) =>
      cause.startsWith("我") ? cause : self ? "我" + cause.replace(/^(每次|每当|只要)我/u, "$1") : whole)
    .replace(/\bI['’]ve\b/giu, "I have").replace(/\bI['’]m\b/giu, "I am");
}

// Separate the topic from the container only when the grammar supports it.
// A phrase like historical fiction or street photography stays intact.
export function focusedSubject(raw: string): string | undefined {
  const subject = raw.trim()
    .replace(/^(?:了)?(?:(?:好几|几|[两三四五六七八九十\d]+)(?:篇|本|部|条|期|份|段|个|套)|大量|很多|不少|一些|各种|一系列|大批)?(?:关于|有关|讲述|介绍)?\s*/u, "")
    .replace(/(?:方面|相关)?(?:的)?(?:专题)?(?:类|方面的|相关的)(?:文章|视频|论文|教程|书籍|播客|专栏|内容|资料|资讯|纪录片)$/u, "")
    .replace(/(?:相关|方面|有关)?的(?:各种|一些|相关|优质|高质量的?)?(?:文章|书籍?|随笔|资料|教程|论文|专栏|播客|短?视频|报道|纪录片|博客|帖子|访谈|内容|资讯|长文|文字|材料|课程|作品|案例|照片)(?:和(?:文章|书籍?|视频|播客|论文|资料))?$/u, "")
    .replace(/(?:相关|方面)(?:文章|视频|书籍|资料|内容|教程|播客|资讯|论文)$/u, "")
    .replace(/(?:上|里|中的?)(?:的)?(?:一些|那些)?(?:高质量的?|优质的?)?(?:博客|帖子|文章|视频|内容|专栏|资讯)(?:内容)?$/u, "")
    .replace(/^(?:(?:a lot of|lots of|several|many|more|all the|a few|various|all kinds of) )?(?:(?:books?|articles?|papers?|essays?|videos?|lectures?|(?:blog )?posts?|newsletters?|podcasts?|blogs?|documentaries|reports?|tutorials?|stories|material|content|research) (?:on|about|related to|covering|regarding) |about )/iu, "")
    .replace(/\s+(?:lately|recently|these days|again and again|over and over|in my (?:free|spare) time|whenever I have (?:free )?time|every (?:day|week|morning|night|evening|month|weekend))$/iu, "")
    .trim();
  // Distinguish sustained exploration from checking operational status or
  // repeating a job requirement. A broad subject or a speech fragment is
  // inadequate even if the underlying activity happens every day.
  if (/^(?:相关|关于|工作|很多|随手|新闻$|几个|一些|这[篇份本些]|那[篇份本些]|一[本篇份期部条]|还[在是]|各种|看一看)|(?:时(?:会|总|先|都|习惯|要|更)|每天|连续|看了|工作用|看过|直到|才停|刚才|家里|家庭|父亲|母亲|爷爷|奶奶|爸爸|妈妈|亲戚|亲人|父母|朋友|伴侣|客户|需求单|待办|进度|审批|日程|进展|考勤|通知|报表|日报|工单|邮件|消息|会议纪要|工作群|聊天记录|构建日志|测试结果|天气预报|路况|日历|时刻表|文件|账单|合同|表格|报告|排期|附件|公告|脚本|状态|上面的|每次|临时|没有|批改|提取|导出|重新|不是)|\b(?:until|whenever|because|instead|these days|to (?:fix|prepare|finish|help|meet|solve|check|deliver|pass|get)|road conditions|forecast|status|logs?|mail|emails?|schedules?|messages?|tasks?|builds?|meetings?|assignments?|reports?|tickets?|deadlines?|documents?|statements?|alerts?|notices?|notifications?|invoices?|receipts?|dashboards?|inbox|calendar|lately|testing results)\b/iu.test(subject)) return;
  if (/^(?:a |an |the (?:news|latest|newest|same)|some |more |another |different |lots of |several |many |a lot of |all |only |daily |various )/iu.test(subject)) return;
  if (!subject || /(?:学会|为了|用于|来做|去做|写个|供我|记住|帮|发给|就会|就想|希望|顺便|然后|接下来|并且|但|别再|这篇|这份|这个|那个|昨天|有点|一边|总是|而已|临时|老板|同学|领导|上司|导师|家属|工作上|作业|需求|代码库|文件夹|上班|下班|同事|到处|链接|截图|流程|老师要求|要交|操作|设置|权限|密码|秘密|好友)|\b(?:me|my|mine|our|your|their|friend|family|manager|colleague|people|while|before|after|until|unless|despite|although|just|without|during|whether|need|help|send|save|make|start|stop|wait|format|files?|options?|tasks?|tools?|screenshots?|prefer|want|wish|would|can|might|could)\b/iu.test(subject)) return;
  if (/^(?:[一几两三四五六七八九十\d]+(?:本|篇|部|期|条|次)|了|过|一下|上了|完了|相关|很多|一些|几乎|不少|东西|资料|内容|方面|视频|相关资料|各种|这种|那些|新的|(?:keep|about|the|an?|more|new|stuff|things|something|them|it|myself|interesting|some|several|lots of|research|material|content|blogs?|videos?|lectures?|news|podcasts?|documentaries|books?|tutorials?))$/iu.test(subject)) return;
  return subject;
}

const frequency = /^(?:经常|常常|平时|平常|有空就|没事就|一有(?:空|时间)(?:就)?|隔三差五(?:就)?|每隔(?:几天|一阵子)|周末|经常会|最近总|几乎每天|几乎每周|每到周末|每天(?:晚上|早上|早晨|睡前|下班后|清晨|午休时)|每晚睡前|睡前|每个周末|每逢周末|业余时间|闲暇时|上下班路上|通勤时|通勤路上|有事没事|有时间就|总是|老是|每天|每晚|每周末|每周|每个月|天天|时常|常年|反复|不断|坚持|一直|持续|不停|总会|老爱|习惯于|习惯|常|总)/u;
const consume = /^(?:会|都|也|还|就|在|爱|忍不住|花时间|抽时间|专门|抽空|主动|反复|经常|不断|去|固定|坚持|喜欢|总|一直|天天|持续|每天|亲自|常常|自己|找时间){0,4}(?:阅读|翻阅|翻看|重看|重读|收藏|收集|订阅|收听|观看|关注|追踪|跟进|练习|练|钻研|琢磨|研究|研读|学习|研习|翻|看看|看|读|听|刷|追|存|逛|拍摄|拍|画)(?:着|了|过)?\s*(.+)$/u;
const recurring = /^(?:every (?:day|night|morning|evening|week|weekend|month)|daily|weekly|on weekends|in my (?:spare|free) time|regularly|often|always|constantly|repeatedly|frequently|usually|habitually|again and again|over and over)$/iu;

// A subject can be implicit in a self-report. A bare frequency + verb is
// ambiguous with a command. Require a volitional marker as well, or the
// speaker's own collection and quantified material. No synthetic first-person
// text is ever bound into history or sent to the model.
export function personalContext(text: string): string | undefined {
  const zh = /^(?:最近|近来|这阵子|这段时间)?(?:一有(?:空|时间)|每个周末|每晚|每天|平时|睡前|下班后|有空|没事|周末)(?:就会忍不住|总是忍不住|总会忍不住|都忍不住|忍不住|总爱|就爱|都爱|就喜欢|总喜欢|都喜欢|习惯于)(.+)$/u.exec(text);
  if (zh) return consume.exec(zh[1]!)?.[1];
  const shelf = /^(?:最近|这阵子|这段时间)?我(?:最近|自己)?的(?:收藏夹|书架|书签|订阅列表|播放列表|阅读记录|收藏|书单|歌单)(?:里|上|中)?(?:最近|这阵子)?(?:几乎都|大多|大部分都?|基本都|一大半都?|多数都?|全|大半都?)(?:是|在讲|关于)\s*(.+)$/u.exec(text);
  if (shelf) return shelf[1];
  return /^(?:(?:most|the majority) of my (?:bookmarks|subscriptions|saved (?:articles|posts|videos)|books|playlists) (?:are|have been)|my (?:bookshelf|bookmarks|playlist|reading list) (?:is|are) (?:full of|mostly)) (.+)$/iu.exec(text)?.[1];
}

// Narrative order varies. A voluntary activity, repetition and a named
// object can be distributed across clauses. Match the relationship, keeping
// the speaker's words intact; never treat bare recurrence as enthusiasm.
const persistence = /(?:一直|反复|坚持|一有空|每(?:天|晚|个?周|逢|个?月)|总(?:会|是|要|得|在|有|喜欢|爱)|常常|经常|几乎都|大多|大半|大部分|全是|一连|连续|隔三差五|[两三四五六七八九十几半多\d]+个?(?:月|星期|周|年))/u;
const pursuit = /(?:阅读|读|翻阅|看|收集|收藏|订阅|练习|研究|研读|学习|练|追|听完|听|拍摄|画|收听|重看|拍|钻研|琢磨)/gu;
const external = /[他她你您它?？“”「」]|的时候|时我|习惯|每次|先|随后|然后|我会用|流程|顺序|重点|格式|命令|总结|必须|默认|优先|仅|除非|只在|讲解|答案|例子|举例|规则|文章开头|不是|没有|不能|不再|不想|不爱|不喜|不算|忘记|偶尔|有时|而已|要求|需要|必须|只有|别人|同事|同学|朋友|孩子|家人|亲戚|伴侣|师傅|老师|父亲|母亲|爸|妈|公司|单位|课上|培训|工作|截止|客户|指派|被迫|监控|上班|检查|日志|通知|报告|服药|吃药|症状|治疗|体检|诊断|医院|病历|操作|更新|请|帮|假设|比如|如果|能否|应该|打算|准备|希望|想要|提醒|安排|计划/u;
export function narratedSubject(text: string): string | undefined {
  if (text.length > 112 || !/我(?!们)/u.test(text) || !persistence.test(text) || external.test(text)) return;
  const clauses = text.split(/[，,、；;。！!]/u).map(s => s.trim()).filter(Boolean);
  if (clauses.length > 2) return;
  if (clauses.length === 2) {
    // The second clause must report continued engagement by the same
    // speaker. It cannot be an attribution, a condition or a new task.
    const detail = clauses[1]!;
    if (!clauses[0]!.includes("我") || /说|讲过|意思|属于|反了|假的|别人|不是|不再|不想|没有|并非|为|要求|活动|课题|同桌|亲属|姐姐|妹妹|哥哥|弟弟|们|建议|转述|角色|例句|传达|指令|言论|写的/u.test(text)) return;
    const duration = /^(?:我)?(?:到现在|至今|到目前为止|已经|一共|连续|持续|坚持|算下来|算起来|前后|加起来|断断续续|连着|每天|每晚|每周|平时|周末){0,3}(?:都|也|又|还|会|坚持|持续|花|有|读|看|练习|练|听|追|攒|拍|收藏|去|了|快|将近|超过){0,5}[一两三四五六七八九十百几半\d]+多?个?(?:小时|分钟|个月|月|周|年|本|册|集|部|期|篇|遍|次|张)(?:多|了|左右|以上|有余){0,2}$/u;
    const progress = /^(?:我)?(?:最近|这阵子|这周|目前|现在|已经|刚刚|刚|又|还在|都|也){1,3}(?:追|看到|读到|听到|练到|学到|拍到|看完|听完|读完|翻到|练完|收集到)[\p{L}\d]{0,12}(?:期|章节?|集|部|册|节|卷|页|本|篇|遍|段|季|级)了?$/u;
    if (!duration.test(detail) && !progress.test(detail)) return;
    if (!persistence.test(clauses[0]!) && !persistence.test(detail)) return;
    const activity = /^(?:最近|这阵子|近来)?我(?:自己|最近|这阵子|业余时间|空闲时|平时|有空|周末|下班后|开始|在|都|会|常|一直|每天){0,4}(?:练习|研读|阅读|读|钻研|学习|拍摄|收集|收藏|收听|追|练)([\p{L}+#-]{2,16})$/u.exec(clauses[0]!);
    if (activity && !activity[1]!.includes("我")) return activity[1];
  }
  const options = new Set<string>();
  function candidate(raw: string) {
    const value = focusedSubject(raw.replace(/^(?:完了?|过|着|了|起了|的是|的都是|的是关于|一些|的是有关|关于|有关|讲述|讲)+/u, "")
      .replace(/(?:方面)?的(?:节目|专访|频道|专辑|课|书|片子)$/u, "")
      .replace(/(?:已经|有|快|将近|了)?[两三四五六七八九十几半多\d]+个?(?:月|星期|周|年)(?:了|之久)?$/u, ""));
    if (!value || !/^[\p{L}\p{N}+#-]{2,16}$/u.test(value) || /[我了这那就还都又把去来要做会才在很得从过]|习惯|时候|开始|时间|自己|几乎|一直|每次|只要|一遍|不|一整|几次|^的|的$|^[起完上下看听读]/u.test(value)) return;
    options.add(value);
  }
  for (const clause of clauses) {
    const pos = clause.indexOf("我");
    if (pos < 0 || clause.includes("我们")) continue;
    // Nominal objects can precede their owner (a collection or body of work).
    const owned = /(?:[一几两三四五六七八九十\d]+(?:整|多|十|百)?[张卷排箱本件册幅套部期篇段首块])([\p{L}+#-]{2,14}?)(?:都|全)?是我/u.exec(clause);
    if (owned && clause.slice(pos).match(pursuit)) candidate(owned[1]!);
    const mine = clause.slice(pos + 1);
    const collection = /(?:几乎|大半|大部分|大多|基本|多半|绝大多数|全)都?是(?:与|关于|有关|讲|介绍)?(.+)$/u.exec(mine);
    if (collection && /收藏|书|读|看|听|播|放|列表|存|练|拍|画|作品|订阅/u.test(mine)) candidate(collection[1]!);
    for (const action of mine.matchAll(pursuit)) {
      const prefix = mine.slice(0, action.index);
      if (/(?:想|问|说|让|做|选|如何|用|由|给|要不要|内容|能|教程|功能|笔记|任务|建议|写|示例|按|阅读|资料|目录|页面)/u.test(prefix)) continue;
      if (!persistence.test(clause) && !/(?:坚持|一直|连续|又|反复|已经|总|主动|固定|空闲|业余)/u.test(mine)) continue;
      candidate(mine.slice(action.index! + action[0].length));
    }
  }
  if (options.size === 1) return [...options][0];
}

export function observedSubject(subject: string): string | undefined {
  const personal = personalContext(subject);
  if (personal) return personal;
  const sustained = /^(?:(?:近|这|最近)[几两三四五六七八九十半\d]+个?(?:月|星期|周|年)(?:以来|来)?我|我(?:近|这|最近)[几两三四五六七八九十半\d]+个?(?:月|星期|周|年)(?:以来|来)?)(?:都|经常|一直|反复|常常|每天|每周|睡前)(.+)$/u.exec(subject);
  if (sustained) return consume.exec(sustained[1]!)?.[1];
  const zh = /^(?:(?:这阵子|最近|近来|近期|这段时间|这几天|这几个月|其实|说实话|平时|每天|每周末|每个周末|每逢周末|每晚|每周|每个月|一有时间|一有空))?我(?:自己|个人)?(?:最近|近来|近期|这段时间|这阵子|这几天|这几个月|这半年|这两年|这段日子|这几年|近几年)?(.+)$/u.exec(subject);
  if (zh) {
    const action = zh[1]!.replace(/^(?:发现|发觉)自己(?=经常|常常|反复|总是|时常|每天|总会)/u, "");
    const lasting = /^(?:已经)?(?:连续|坚持|持续)(?:了)?(?:[两三四五六七八九十几半\d]+个?(?:月|星期|周|年)|多年|半年)(?:以来|了|都)?(.+)$/u.exec(action);
    if (lasting) return consume.exec(lasting[1]!)?.[1];
    const elapsed = /^(?:已经|坚持|持续)(.+?)(?:有|快|了)?(?:[两三四五六七八九十几半\d]+个?(?:月|星期|周|年)|多年|半年)(?:了)?$/u.exec(action);
    if (elapsed) return consume.exec(elapsed[1]!)?.[1];
    const affinity = /^(?:也|还|尤其)?对(.{2,56}?)(?:很|特别|越来越|有点|非常|十分|相当)?(?:着迷|入迷|上头|有兴趣|感兴趣)$/u.exec(action);
    const hobby = /^的(?:业余|个人)?爱好(?:是|包括)(.{2,56})$/u.exec(action);
    if (hobby) return hobby[1];
    if (affinity) return affinity[1];
    const absorbed = /^(?:也|还|特别|很|挺|非常|有点|越来越){0,3}(?:沉迷于?|沉浸在|迷上了?|痴迷于?)(.{2,56}?)(?:当中|之中)?$/u.exec(action);
    if (absorbed) return absorbed[1];
    const repeated = /^(?:一|每当|每次|只要)(?:看到|刷到|遇到|读到|碰到)(.{2,56}?)(?:就|都)(?:会|要|忍不住|想|顺手|先){0,3}(?:点开(?:看|阅读|细看)?|看完|收藏(?:起来)?|保存(?:下来)?|点进去(?:看)?|读完|存下来|加入收藏夹)$/u.exec(action);
    if (repeated) return repeated[1];
    const effort = /^(?:一直|经常|每天|每周|每晚|平时)?(?:都|会|在){0,3}(?:花|投入|抽出)(?:了)?(?:大量|不少|很多|大把|好些|大半|很多的)(?:的)?(?:时间|精力)(?:在|来|去)?(.+)$/u.exec(action);
    if (effort) return consume.exec(effort[1]!)?.[1];
    const invested = /^(?:一直|经常|每天|每周|平时)?(?:都|会)?在(.{2,56}?)上(?:花|投入)(?:了)?(?:大量|不少|很多|大把|好些|大半)(?:的)?(?:时间|精力)$/u.exec(action);
    if (invested) return invested[1];
    const prefix = frequency.exec(action)?.[0];
    if (prefix || /^(?:平时|每天|每周末|每个周末|一有空|每逢周末|每晚|每周|每个月|一有时间)我/u.test(subject)) {
      const rest = action.slice(prefix?.length ?? 0).replace(/^(?:都|会){0,2}(?:花|抽出)(?:半|一|两|几|十|三十|\d{1,3})(?:个)?(?:小时|分钟)(?:来|去)?/u, "");
      const saved = /^(?:都|会|在|主动|反复|顺手){0,3}把(.{2,56}?)(?:加入收藏夹|存下来|收进收藏夹|收藏起来|加入书签|加到收藏夹里?)$/u.exec(rest);
      return saved?.[1] ?? consume.exec(rest)?.[1];
    }
    const many = /^(?:已经|又|连续|一口气|这阵子)?(?:收藏|阅读|看完|读完|听完|读|看|听)了((?:很多|不少|大量|(?:好几|[两三四五六七八九十]|[2-9])(?:篇|本|期|部|条|段))(?:关于|有关)?.+)$/u.exec(action);
    return many?.[1];
  }

  const en = /^(?:(recently|lately|every (?:day|morning|evening|week|weekend|night|month)|on weekends|in my (?:spare|free) time) )?I (.+)$/iu.exec(subject);
  if (!en) return;
  const claim = en[2]!;
  const affinity = /^(?:(?:am|have been) (?:really |especially |particularly |increasingly |getting )?(?:drawn to|fascinated by|obsessed with|hooked on|into|interested in|a (?:big )?fan of)|have a soft spot for|(?:always |often )?gravitate (?:towards?|to)|(?:keep |always )(?:returning|coming back) to) (.+)$/iu.exec(claim);
  if (affinity) return affinity[1];
  const duration = /^(?:keep|keep on|find myself|am always|am constantly|have been|have consistently been|have recently been|have lately been|regularly|often|always|constantly|repeatedly|frequently|usually|habitually|tend to) (.+)$/iu.exec(claim);
  const schedule = /^(.+) (every (?:day|night|morning|evening|week|weekend|month)|daily|weekly|on weekends|in my (?:spare|free) time|regularly|all the time)$/iu.exec(claim);
  const work = /^(?:spend|have spent|have been spending) (?:hours|most of my (?:free|spare) time|a lot of time|most weekends|my weekends|every evening|(?:an hour|\d+ (?:hours?|minutes)) (?:a|every|each) (?:day|week|evening)) (.+)$/iu.exec(claim);
  const action = work?.[1] ?? duration?.[1] ?? schedule?.[1] ?? (recurring.test(en[1] ?? "") ? claim : undefined);
  if (!action) return;
  return /^(?:reading|read|watch(?:ing)?|listen(?:ing)? to|collect(?:ing)?|bookmark(?:ing)?|sav(?:e|ing)|follow(?:ing)?|explor(?:e|ing)|stud(?:y|ying)|practi[cs](?:e|ing)|revisit(?:ing)?|look(?:ing)? up|dig(?:ging)? into|research(?:ing)?) (.+)$/iu.exec(action)?.[1];
}
