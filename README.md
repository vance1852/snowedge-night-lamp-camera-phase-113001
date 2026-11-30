# 夜游雪道照明的拍摄频闪与分区调光验收

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

cycles 中的 on 是每周期亮灯半开段；phase 是相对共同节拍的偏移范围。区域 min 是完整周期的平均实照下限，bandMax 是同一预约曝光序列的每帧平均亮度差上限。meter、band 为实际读回。ack 只记录下发确认。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。
