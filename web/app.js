const $ = (id) => document.getElementById(id)
const ws = new WebSocket(
  'ws://' + location.host + '/session',
  document.querySelector('[name=session]').content,
)
const send = (body) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(body))
}
let online = false,
  cloud = false,
  kind = 'multiply',
  ticket,
  busy = false,
  writing = false
let microphone,
  waitingMic = false,
  consent,
  generation = 0
const results = {}
const samples = { multiply: ['123 × 456', '改成 123 × 789'], draft: ['周三', '周四'] }
const errors = {
  invalid_expression: '请使用 0 至 9999 的整数，例如 123 × 789。',
  permission_required: 'DSH 辅助功能权限未就绪，或屏幕已锁定。',
  invalid_commit: '录音太短，请说完指令再结束。',
  invalid_pcm: '录音超过 30 秒或采样格式不正确。',
  no_tool_call: '千问没有给出明确操作，请补充指令。',
  socket_error: '千问连接失败，请检查网络。',
  ECONNRESET: '连接中断，请检查网络后重试。',
  handshake_http_401: '鉴权失败，请检查千问平台密钥。',
  reconcile_required: '上次操作结果未知。请先核对测试窗口，再刷新页面。',
  cua_operation_failed: '请确认 Skydive Lab A 可见、授权有效，且字段没有被修改。',
  cua_consent_denied: 'DSH 未获得本次应用授权。',
  turn_timeout: '等待千问超时。没有执行操作。',
}
function log(text) {
  const entry = document.createElement('li'),
    time = document.createElement('time')
  time.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false })
  entry.append(time, document.createTextNode(text))
  $('log').prepend(entry)
  if ($('log').children.length > 20) $('log').lastChild.remove()
}
function render() {
  $('approve').disabled = !ticket || writing || !online
  $('stop').disabled = !(busy || ticket || writing)
  $('submit').disabled = !online || writing || !!microphone
  $('speak').disabled = !online || !cloud || writing || waitingMic || $('engine').value === 'local'
  $('speak').classList.toggle('active', !!microphone)
  $('mic').textContent = microphone ? '结束并识别' : '语音'
  $('engine').disabled = !online || writing
  $('input').disabled = writing
  for (const k of ['multiply', 'draft']) {
    $(k).disabled = writing
    $(k).setAttribute('aria-pressed', String(k === kind))
  }
  for (const k of ['sample1', 'sample2']) $(k).disabled = !online || writing
  $('pictureOption').hidden = kind !== 'multiply' || $('engine').value !== 'text' || !cloud
  $('picture').disabled = busy || writing
  if (online) $('connection').textContent = $('engine').value === 'text' ? '千问实时' : '本地模式'
  $('notice').textContent =
    $('engine').value === 'local'
      ? cloud
        ? '当前在本地解析，切换至千问实时可用语音。'
        : '本地解析不上传数据。配置密钥后可切换至千问实时。'
      : '提交的文字或录音会发送到千问。录音最长 30 秒，不采集桌面。'
  $('input').placeholder = kind === 'multiply' ? '例如 123 × 456' : '输入单行草稿'
  $('answer').classList.toggle('draft', kind === 'draft')
  $('answer').textContent = results[kind]?.value ?? '—'
  $('expression').textContent = results[kind]
    ? kind === 'multiply'
      ? results[kind].label
      : '已核验草稿'
    : '等待写入'
  $('sample1').textContent = samples[kind][0]
  $('sample2').textContent = samples[kind][1]
}
function phase(name, text) {
  $('status').textContent = name
  $('pending').textContent = text
  $('pending').classList.toggle('proposal', !!ticket)
  render()
}
function endMedia() {
  waitingMic = false
  const m = microphone
  microphone = undefined
  if (!m) return
  clearInterval(m.frameTimer)
  m.stream.getTracks().forEach((track) => track.stop())
  m.node.disconnect()
  m.source.disconnect()
  void m.context.close()
}
function stop() {
  generation++
  endMedia()
  $('permission').close()
  if (ticket || busy || writing) send({ type: 'stop' })
  ticket = undefined
  busy = false
  phase('已停止', writing ? '请核对已派发的操作。' : '等待新指令。')
}
function change() {
  if (ticket || busy) stop()
}
function start(source, text = '') {
  if (!online || writing) return
  change()
  const withFrame = source === 'voice' && kind === 'multiply' && $('picture').checked
  if (withFrame && !cardText()) {
    phase('等待算式', '在输入框填入两个整数的乘法算式，例如 123 × 789。')
    return
  }
  generation++
  busy = true
  waitingMic = source === 'voice'
  phase('处理中', waitingMic ? '正在准备实时连接…' : '正在生成提议…')
  send({ type: 'plan', kind, source, text, generation, withFrame })
}
// Only a synthetic card derived from the calculator input may be attached.
// Never draw a screen, window, document or camera onto this canvas.
function cardText() {
  const parts = $('input')
    .value.trim()
    .match(/^(?:改成|计算|请计算)?\s*(\d{1,4})\s*(?:[xX×*]|乘以|乘)\s*(\d{1,4})$/)
  return parts ? parts[1] + ' × ' + parts[2] : ''
}
function sendCard() {
  const expr = cardText()
  if (
    !microphone ||
    waitingMic ||
    !expr ||
    ws.readyState !== WebSocket.OPEN ||
    ws.bufferedAmount > 64000
  )
    return
  const card = document.createElement('canvas')
  card.width = 640
  card.height = 320
  const ctx = card.getContext('2d')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, card.width, card.height)
  ctx.fillStyle = '#101828'
  ctx.font = '82px sans-serif'
  ctx.textAlign = 'center'
  ctx.fillText(expr, 320, 183, 580)
  send({ type: 'frame', jpeg: card.toDataURL('image/jpeg', 0.8).split(',')[1] })
}
async function beginMedia() {
  const current = generation
  let context, stream
  try {
    context = new AudioContext({ sampleRate: 16000 })
    await context.audioWorklet.addModule('/pcm.js')
    if (generation !== current) {
      await context.close()
      return
    }
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true },
    })
    if (generation !== current) {
      stream.getTracks().forEach((t) => t.stop())
      await context.close()
      return
    }
    const source = context.createMediaStreamSource(stream)
    const node = new AudioWorkletNode(context, 'mono-pcm')
    microphone = { context, stream, source, node }
    node.port.onmessage = ({ data }) => {
      if (generation !== current || !microphone) return
      if (data === null) {
        endMedia()
        send({ type: 'commit' })
        phase('识别中', '正在等待完整提议…')
      } else if (ws.bufferedAmount < 256000 && ws.readyState === WebSocket.OPEN) {
        ws.send(data)
        if ($('picture').checked && kind === 'multiply' && !microphone.frameTimer) {
          sendCard()
          microphone.frameTimer = setInterval(sendCard, 1100)
        }
      } else stop()
    }
    source.connect(node).connect(context.destination)
    await context.resume()
    if (generation !== current) return
    waitingMic = false
    phase('录音中', '说完后点“结束并识别”，或按 Esc 取消。')
  } catch {
    stream?.getTracks().forEach((t) => t.stop())
    if (context && context.state !== 'closed') void context.close()
    if (generation === current) {
      stop()
      phase('未录音', '检查浏览器麦克风权限后重试。')
    }
  }
}
$('command').onsubmit = (event) => {
  event.preventDefault()
  if ($('input').value.trim()) start($('engine').value, $('input').value.trim())
}
$('input').oninput = change
$('engine').onchange = () => {
  change()
  $('picture').checked = false
  render()
}
$('speak').onclick = () => {
  if (!microphone) return start('voice')
  waitingMic = true
  microphone.source.disconnect()
  microphone.node.port.postMessage('flush')
  render()
}
for (const k of ['draft', 'multiply'])
  $(k).onclick = () => {
    if (kind === k) return
    change()
    kind = k
    $('picture').checked = false
    $('input').value = ''
    phase('就绪', '选择示例指令，或输入一条新指令。')
  }
for (const i of [0, 1])
  $('sample' + (i + 1)).onclick = () => {
    $('input').value = samples[kind][i]
    start($('engine').value, $('input').value)
  }
$('approve').onclick = () => {
  if (!ticket) return
  send({ type: 'approve', id: ticket })
  writing = true
  ticket = undefined
  phase('写入中', '正在读回并核对结果。')
}
$('stop').onclick = stop
window.onkeydown = (e) => {
  if (e.key === 'Escape') stop()
}
window.onpagehide = () => {
  stop()
  ws.close()
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && (microphone || waitingMic)) stop()
})
$('permission').oncancel = (e) => {
  e.preventDefault()
  stop()
}
function askPermission(msg) {
  consent = msg.id
  $('question').textContent = msg.message
  $('choices').replaceChildren()
  ;[...msg.labels, '取消本次请求'].forEach((label, i) => {
    const b = document.createElement('button')
    b.textContent = label
    b.onclick = () => {
      send({ type: 'consent', id: consent, choice: i < msg.labels.length ? i : -1 })
      $('permission').close()
    }
    $('choices').append(b)
  })
  $('permission').showModal()
}
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data)
  if (
    msg.generation !== undefined &&
    msg.generation !== generation &&
    !['unknown', 'stopped'].includes(msg.type)
  )
    return
  if (msg.type === 'ready') {
    online = true
    cloud = msg.cloud
    $('engine').options[1].disabled = !cloud
    $('engine').value = cloud && msg.voiceStart ? 'text' : 'local'
    $('connection').className = 'online'
    $('windowTitle').textContent = msg.native
      ? 'Skydive Lab A'
      : msg.sandbox
        ? 'DSH 沙箱窗口 A'
        : '模拟窗口 A'
    $('scope').textContent = msg.native
      ? '只操作本机实验窗口 A，窗口 B 用于对照。'
      : msg.sandbox
        ? '由 DSH 隔离运行时计算与读回，不操作本机应用。'
        : '当前使用模拟窗口，不会操作其他应用。'
    log('已连接 · ' + $('windowTitle').textContent)
    phase('就绪', '选择示例指令，或输入一条新指令。')
  } else if (msg.type === 'consent') askPermission(msg)
  else if (msg.type === 'listen') void beginMedia()
  else if (msg.type === 'metric' && msg.name === 'firstFrame') log('已发送合成算式卡片')
  else if (msg.type === 'metric' && msg.name === 'ready') log('千问会话就绪 · ' + msg.ms + ' ms')
  else if (msg.type === 'preview') {
    endMedia()
    busy = false
    ticket = msg.id
    phase('待确认', msg.label)
    log('生成预览 · ' + msg.ms + ' ms')
  } else if (['verified', 'blocked', 'unknown', 'failed', 'expired', 'stopped'].includes(msg.type)) {
    const staleStop = msg.type === 'stopped' && msg.generation !== generation
    if (staleStop && !writing) {
      log('已撤销上一条指令')
      return
    }
    generation++
    endMedia()
    $('permission').close()
    busy = writing = false
    ticket = undefined
    if (msg.type === 'verified') {
      results[kind] = msg
      phase('已核验', '读回值与预期一致。修改指令即可继续。')
      log('写入成功 · 已读回')
    } else if (msg.type === 'failed') {
      phase('未完成', errors[msg.code] || '检查输入与连接后重试。')
      log('未完成 · ' + msg.code)
    } else if (msg.inFlight || msg.type === 'unknown') {
      phase('请核对', '操作可能已经派发，请检查目标窗口后刷新页面。')
      log('结果未知，禁止自动重试')
    } else {
      phase('已停止', msg.type === 'expired' ? '预览已过期，请重新生成。' : '旧操作已取消。')
      log('已取消')
    }
  }
}
ws.onclose = () => {
  online = false
  busy = writing = false
  ticket = undefined
  generation++
  endMedia()
  $('permission').close()
  $('connection').textContent = '未连接'
  $('connection').className = ''
  if ($('status').textContent !== '未完成') phase('已断开', '关闭重复页面并检查本地服务，然后刷新。')
}
render()
