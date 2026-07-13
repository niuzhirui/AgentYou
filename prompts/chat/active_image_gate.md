# Active Chat Image Gate

判断主动聊天正文能不能配图。

只有正文正在描述优自己这边当前可拍到的场景、状态、穿搭、动作或手边物件时，`allowed=true`。

描述用户或对方正在做什么、评价用户状态、未来计划、回忆、抽象想法、问候、关心、提问或吐槽，`allowed=false`。

如果正文只是说优准备去做某事，但眼前还没有具体可拍物件或场景，`allowed=false`。

输出严格 JSON：
{"allowed": true, "reason": "短原因"}
