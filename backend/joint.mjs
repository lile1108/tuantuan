// Called only by the disposable Python fixture harness.
import assert from "node:assert/strict";
import { BackendClient } from "../bridge/dist/client.js";
import { DEFAULT_ALLOWED_CHANNELS, loadBridgeConfig } from "../bridge/dist/config.js";
import { handleBeforeDispatch } from "../bridge/dist/inbound.js";
import { RedactedLogger } from "../bridge/dist/logger.js";
import { OutboxProcessor } from "../bridge/dist/outbox.js";
import { createFixtureRouteStore } from "../bridge/dist/routes.js";

const port = Number(process.env.NHB_TEST_PORT ?? 8787);
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
const apiBaseUrl = `http://127.0.0.1:${port}`;
const localToken = process.env.NHB_TEST_SECRET;
assert.ok(localToken);
const client = new BackendClient({ apiBaseUrl, localToken, turnTimeoutMs: 12000 });
assert.equal((await client.getHealth()).health.mode, "fixture");
const routes = createFixtureRouteStore();
const logger = new RedactedLogger({retainInMemory:true});
const deps = {client, routes, logger, allowedChannels:DEFAULT_ALLOWED_CHANNELS};
let seq = 0;
async function say(i,content,messageId = "joint_"+ ++seq) {
  return handleBeforeDispatch({
    channelId:"openclaw-weixin", accountId:"sim-wx-acct-"+ "abc"[i],
    conversationId:"sim-wx-peer-"+ (i+1), isGroup:false, content, messageId
  },undefined,deps);
}
const first = await say(1,"以后叫我王老师","joint_repeat");
assert.equal(first.handled,true);
assert.match(first.text,/王老师/);
assert.deepEqual(await say(1,"以后叫我王老师","joint_repeat"),{handled:true});
await say(1,"同意接收邀请");
await say(1,"只允许告诉小满：有个爸爸熟悉的声音");
assert.match((await say(0,"爸爸的声音照片")).text,/王奶奶/);
assert.match((await say(0,"带话给王奶奶：出一道声音谜题好吗？")).text,/确认带话/);
const sent=[];
const config=loadBridgeConfig({mode:"fixture",apiBaseUrl,localToken,enablePush:false});
const processor=new OutboxProcessor({...deps,config,transport:{
  isRealTransport:false, async send(req){sent.push(req);return {status:"submitted"};}
}});
assert.equal((await processor.processNext()).outcome,"empty");
await say(0,"确认带话");
const result=await processor.processNext();
assert.equal(result.reportOk,true);
assert.equal(result.reportedStatus,"submitted");
assert.equal((await processor.processNext()).outcome,"empty");
assert.equal(sent.length,1);
assert.equal(sent[0].accountId,"sim-wx-acct-b");
assert.equal(sent[0].peerId,"sim-wx-peer-2");
assert.equal(sent[0].text,"小满说：「出一道声音谜题好吗？」");
await say(1,"仅本人可见");
assert.doesNotMatch((await say(0,"爸爸的声音照片")).text,/王奶奶|熟悉/);
await say(0,"带话给王奶奶：再来一题");
await say(0,"确认带话");
await say(0,"撤回");
assert.equal((await processor.processNext()).outcome,"empty");
await say(2,"记住：宠物名字=布丁");
assert.match((await say(2,"还记得宠物名字吗")).text,/布丁/);
assert.doesNotMatch((await say(0,"还记得宠物名字吗")).text,/布丁/);
await say(2,"教给全家：猜中就拍三下手");
assert.match((await say(1,"游戏怎么玩")).text,/拍三下手/);
await say(2,"撤回");
assert.doesNotMatch((await say(1,"游戏怎么玩")).text,/拍三下手/);
await say(0,"允许找话题：玩偶毛衣");
await say(1,"允许找话题：织毛衣");
assert.doesNotMatch((await say(0,"查找话题")).text,/王奶奶/);
await say(1,"只允许告诉小满：我会针线活");
assert.match((await say(0,"查找话题")).text,/我会针线活/);
assert.match((await say(0,"明天参加接力比赛，有点害怕接力棒掉了")).text,/确认关心/);
assert.match((await say(0,"确认关心")).text,/记下/);
assert.equal((await processor.processNext()).outcome,"empty");
await say(0,"取消关心");
await say(0,"教给全家：声音照片");
await say(2,"教给全家：猜错只提示一次");
assert.match((await say(1,"来玩声音照片")).text,/小骨头/);
assert.match((await say(1,"我猜气球")).text,/下雨天/);
assert.match((await say(1,"提示")).text,/用过/);
assert.match((await say(1,"我猜雨伞")).text,/猜中/);
await say(2,"撤回");
await say(0,"撤回");
assert.doesNotMatch((await say(1,"来玩声音照片")).text,/小骨头/);
assert.match((await say(1,"晚安")).text,/晚安/);
console.log("PASS joint fixture", port, " one mock submission, no WeChat");
