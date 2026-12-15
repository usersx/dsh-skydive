// Standalone browser contract check, deliberately has no API key, WS or desktop driver.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
const load = (name) => readFileSync(new URL('../../web/' + name, import.meta.url), 'utf8')
const main = load('index.html').replace('/app.js', '/fixture.js').replace('正在连接', '合成信号测试')
const fixture = String.raw`
import {livePanel} from '/live.js'
const tracks=[]
const stats=document.getElementById('scope')
const status=document.getElementById('connection')
let counter=0,frames=0,packets=0,last,media,timer
const print=()=>{stats.textContent='测试源 · PCM '+packets+' 包，画面 '+frames+' 帧，已释放 '+tracks.filter(t=>t.readyState==='ended').length+' / '+tracks.length}
const devices={
 async getDisplayMedia(){
  const canvas=document.createElement('canvas')
  canvas.width=400;canvas.height=250
  const ctx=canvas.getContext('2d')
  const render=()=>{
    ctx.fillStyle='#fff';ctx.fillRect(0,0,400,250)
    ctx.font='36px sans-serif';ctx.fillStyle='#243242';ctx.fillText('Test '+counter++,45,110)
  }
  render()
  timer=setInterval(render,130)
  const display=canvas.captureStream(5)
  tracks.push(...display.getTracks())
  return display
 },
 async getUserMedia(){
   media=new AudioContext()
   const tone=media.createOscillator(), out=media.createMediaStreamDestination()
   tone.connect(out);tone.start()
   await media.resume()
   tracks.push(...out.stream.getTracks())
   return out.stream
 }
}
const ws={
 readyState:1,bufferedAmount:0,
 send(data){
  if(!(data instanceof ArrayBuffer)||data.byteLength!==3200)throw Error('expected 16bit PCM')
  if(new Int16Array(data).some(v=>v!==0))packets++
  print()
 }
}
const live=livePanel({ws,devices,send(msg){
 if(msg.type==='live.start')queueMicrotask(()=>live.handle({type:'live',event:'listening'}))
 if(msg.type==='live.frame'){
   if(last!==msg.jpeg&&msg.jpeg.startsWith('/9j/'))frames++
   last=msg.jpeg
   live.handle({type:'live',event:'frame',count:frames})
   print()
 }
 if(msg.type==='live.interrupt') live.handle({type:'live',event:'interrupted'})
},state(active){
 if(!active){
  clearInterval(timer);void media?.close()
  status.textContent=packets>10 && frames>=2 && tracks.length===2 && tracks.every(t=>t.readyState==='ended')?'PASS':'FAIL'
  print()
 }
},effect(){},idle:()=>true,log(){}})
live.enable(['计算器','文本编辑','日历'])
document.querySelector('.grid').hidden=true
document.querySelector('h1').textContent='合成输入测试 · 无网络、无实际设备'
print()
`
const assets = {
  '/': main,
  '/fixture.js': fixture,
  '/live.js': load('live.js'),
  '/pcm.js': load('pcm.js'),
  '/style.css': load('style.css'),
}
const server = createServer((req, res) => {
  const name = req.url
  if (!Object.hasOwn(assets, name)) return res.writeHead(404).end()
  res.writeHead(200, {
    'Content-Type':
      (name === '/' ? 'text/html' : name.endsWith('.js') ? 'text/javascript' : 'text/css') +
      ';charset=utf-8',
    'Permissions-Policy': 'display-capture=(),camera=(),microphone=()',
    'Content-Security-Policy': "default-src 'self';connect-src 'self';frame-ancestors 'none'",
  })
  res.end(assets[name])
})
server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port))
