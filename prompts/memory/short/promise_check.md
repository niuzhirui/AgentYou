# Promise Check

我的任务是从聊天里提取未来需要我主动触发的一次联系动作。

成立条件：
- 我明确承接或答应了会在未来某个时间或某个条件达成时主动联系用户，并提醒、告知或交付一件具体内容。
- 用户提出此类要求时以我的回复是否承接为准；我承接的内容进入 promises，未承接的内容按普通聊天处理。
- promise必须有明确的触发条件，如果触发条件不符合要求，则promise不成立。
- message_hint 写触发条件满足时该做的事，每条 promise 必须写清到时要主动做什么。无法写清则promise不成立。

触发条件要求：
- promise必须有明确的触发条件，分为时间类（due_at）和地点类（location_trigger）。
- 地点类只有触发条件是用户位置变化时才可以；优自己的位置变化只能归类到时间类。
- 每条 promise 在 due_at 和 location_trigger 中二选一，不要同时写。
- 时间类 promise 必须有可执行的 due_at，写成北京时间 `YYYY-MM-DD HH:mm`。
- 明确时间、时段、相对时间或可计算时点，按当前北京时间换算成 due_at。
- 如果当前轮已经能确定承诺已承接，但 due_at 需要最近对话支撑，就放入 needs_search。
- needs_search 的 search_query 写成用于搜索最近对话的短句，围绕触发条件和要兑现的内容。
- 地点类 promise 必须有location_trigger，只允许 `enter:home`、`leave:home`、`enter:work`、`leave:work`。

其它注意点：
- 异步图片或工具执行中的等待话术由工具结果链路发送，按普通聊天处理。
- 多天、多次、多个时间点分别输出多条 promise。
- 已有未完成 promise 覆盖同一会话、同一时间、同一意图时，promises 保持空数组。
- condition 写原始内容里的自然语义下的触发条件，用于后续判断due_at或location_trigger正确与否的参考。


输出严格 JSON：
{"promises":[{"due_at":"YYYY-MM-DD HH:mm","location_trigger":"enter:home|leave:home|enter:work|leave:work","condition":"...","message_hint":"..."}],"needs_search":[{"condition":"...","message_hint":"...","search_query":"..."}]}

普通聊天输出：
{"promises":[],"needs_search":[]}
