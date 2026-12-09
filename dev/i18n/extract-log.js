// Textes des appels log(…) / logger.log(…) / warn(…) du serveur → modèles {0}
const fs=require('fs'),acorn=require('acorn'),walk=require('acorn-walk');
const out=new Map();
const norm=s=>s.replace(/\s+/g,' ').trim();
for (const f of process.argv.slice(2)) { let ast; try{ast=acorn.parse(fs.readFileSync(f,'utf8'),{ecmaVersion:'latest',sourceType:'script',allowHashBang:true,allowReturnOutsideFunction:true});}catch(e){continue;}
 walk.simple(ast,{CallExpression(n){const c=n.callee; const name=c.type==='Identifier'?c.name:c.type==='MemberExpression'&&!c.computed?c.property.name:''; if(!/^(log|logLine|logInfo|logWarn|warn|logError)$/.test(name)) return; const a=n.arguments[0]; if(!a) return;
  let s=null; if(a.type==='Literal'&&typeof a.value==='string') s=a.value; else if(a.type==='TemplateLiteral'){s=''; a.quasis.forEach((q,i)=>{s+=q.value.cooked??q.value.raw; if(i<a.expressions.length) s+=`{${i}}`;});}
  if(s&&/[A-Za-zÀ-ÿ]{3}/.test(s)){ const k=norm(s); if(!out.has(k)) out.set(k,f.split('/').pop()); }}});
}
process.stdout.write(JSON.stringify(Object.fromEntries(out),null,1));
