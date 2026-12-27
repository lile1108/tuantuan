"""Render the saved fictional holdout results without calling any provider."""

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2] / "docs" / "验收v28"
TEMPLATE = """<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>团团 · 32 问检索复核</title>
<style>
*{box-sizing:border-box}body{font:16px/1.6 system-ui,sans-serif;margin:0;background:#fbf8ef;color:#342d21}
main{max-width:1050px;margin:auto;padding:5vw 4vw}h1{font:700 clamp(26px,4vw,43px)/1.3 serif;margin:.35em 0}
h2{font-size:20px;margin:28px 0 10px}small,summary{color:#676051}b{color:#3b623d}p{max-width:48em}
.metrics,.line{display:grid;gap:12px;grid-template-columns:repeat(3,1fr)}
.metrics>div{background:#e9edda;padding:14px 18px;border-radius:16px}
strong{display:block;font-size:28px}button{background:white;border:1px solid #d8d4c6;color:inherit;padding:9px 14px;border-radius:20px;font:inherit;cursor:pointer}
button[aria-pressed=true]{background:#37543a;color:white}section{display:flex;flex-wrap:wrap;gap:6px}
article{border-top:1px solid #dbd4c1;padding:16px 0}h3{font-size:17px;margin:4px 0}
.line div{background:#eff2e8;border-radius:9px;color:#31502f;padding:8px 13px}.line .miss{background:#f9e2d2;color:#852f14}
.line small{display:block}details{margin:15px 0}summary{cursor:pointer}
@media(max-width:570px){.line{grid-template-columns:1fr;gap:5px}.line small{display:inline-block;width:6.6em}.metrics{gap:4px}.metrics>div{padding:10px;font-size:13px}strong{font-size:22px}}
</style><main><b>团团　／　检索复核　·　V28</b>
<h1>同一句话，三种检索会想起什么？</h1>
<p>32 个虚构问题中，加入本机语义模型后，10 道改述题从 4 道完全正确提升到 8 道。仍有两道未解决，分别是雨伞位置与阳台菜园。</p>
<div class="metrics" id="metrics"></div>
<details><summary>如何读这些结果</summary><p>完全正确要求返回主题与预期完全一致，多一条也算错。Recall@5 是 24 个正例各自找回目标比例的平均值。另有 8 个问题应当留空。测试与模型开发分开，不能外推到真实家庭。对比的是检索结果，不是 AI 回答质量。</p>
<p>正式家庭默认使用新版稀疏检索。BGE 在另外 46 道开发题中误取过一次无关记忆。本报告只展示离线虚构主题，不联网。</p></details>
<h2>逐题核对</h2><section id="filters"></section><p id="count" aria-live="polite"></p><div id="list"></div></main>
<script>
const runs=DATA_HERE, labels=['原版','新版默认','新版 + BGE'];
const same=(a,b)=>a.length===b.length&&a.every(k=>b.includes(k));
function add(parent,tag,text){const e=document.createElement(tag);e.textContent=text;parent.append(e);return e}
runs.forEach(({summary:s},i)=>{const box=add(document.getElementById('metrics'),'div',labels[i]);add(box,'strong',s.exact+'/32');add(box,'small','召回 '+(s.recall5*100).toFixed(1)+'%')});
function show(k){
 document.querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed',String(b.textContent===k)));
 const list=document.getElementById('list'); list.replaceChildren();
 runs[0].rows.forEach(({query,expected,group},i)=>{
 const results=runs.map(r=>r.rows[i].got);
 if(k==='仍有错误' ? same(results[2],expected) : k==='结果改变' ? results.every(a=>same(a,results[0])) : k!=='全部'&&k!==group)return;
 const row=add(list,'article',''); add(row,'small',(i+1)+' · '+group+'　预期 '+(expected.join('、')||'留空'));add(row,'h3',query);
 const line=add(row,'div','');line.className='line';
 results.forEach((a,j)=>{const el=add(line,'div','');add(el,'small',labels[j]);const ok=same(a,expected);el.append((ok?'✓ ':'× ')+(a.join('、')||'留空'));if(!ok)el.className='miss'})
 });document.getElementById('count').textContent='显示 '+list.children.length+' 题';
}
for(const k of ['结果改变','仍有错误','直问','改述','多项','排除','留空','全部'])add(document.getElementById('filters'),'button',k).onclick=()=>show(k)
show('结果改变')
</script></html>"""


def main():
    runs = [
        json.loads((ROOT / (label + ".json")).read_text("utf8"))
        for label in ["v27", "sparse", "bge"]
    ]
    for i, row in enumerate(runs[0]["rows"]):
        assert all(
            run["rows"][i]["query"] == row["query"]
            and run["rows"][i]["expected"] == row["expected"]
            for run in runs
        )
    (ROOT / "逐题对比.html").write_text(
        TEMPLATE.replace(
            "DATA_HERE", json.dumps(runs, ensure_ascii=False).replace("<", r"\u003c")
        ),
        encoding="utf8",
    )


if __name__ == "__main__":
    main()
