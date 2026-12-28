import {spawn} from 'node:child_process'; import {createInterface} from 'node:readline';
const p=spawn('codex',['app-server'],{stdio:['pipe','pipe','ignore']});
const s=o=>p.stdin.write(JSON.stringify(o)+'\n');
createInterface({input:p.stdout}).on('line',l=>{const m=JSON.parse(l); if(m.id===1){s({method:'initialized'});s({id:2,method:'account/rateLimits/read'})} if(m.id===2){console.log(JSON.stringify(m.error ?? m.result.rateLimits, null, 2));p.kill();process.exit()}});
s({id:1,method:'initialize',params:{clientInfo:{name:'samut-probe',title:'probe',version:'0'}}});
setTimeout(()=>{console.log('timeout');p.kill();process.exit()},15000);
