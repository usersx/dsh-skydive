// Plain browser MediaStream capture. Nothing is captured on load or restored
// automatically after a navigation. The browser's share picker owns the source.
const labels = {
  live_idle: '已静音或空闲 90 秒，自动结束共享。',
  live_duration: '已到 10 分钟会话上限，请重新确认共享范围。',
  live_stale_frame: '画面已停更，已停止。检查共享窗口是否最小化。',
  live_input_lost: '音频流中断，已停止。',
  live_declined: '未获得确认，已结束本次实时协作。',
  live_scope: '模型选择了授权范围外的应用，已停止。请重新选择应用。',
  live_repeat: '检测到模型试图重复操作，已停止。',
  live_limit: '单条指令达到 8 步上限，已停止。',
  live_unavailable: '无法启动实时模式，请检查千问密钥、DSH 和连接状态。',
  live_backpressure: '网络积压，已断开以避免过期操作。',
  live_timeout: '模型响应超时，已停止。',
  live_protocol: '实时接口响应异常，已停止。',
  asr_error: '千问实时转写不可用，请检查模型权限与额度。',
  omni_error: '千问多模态服务返回错误，已停止。',
  cua_consent_denied: '没有获得应用授权，已停止。',
  mac_control_unavailable: '未找到唯一且可操作的目标控件，已停止。',
  mac_changed: '窗口或界面发生变化，未执行旧指令。',
  mac_ambiguous_window: '请只保留一个可见目标窗口。',
  mac_protected: '窗口包含受保护控件或对话框，已停止。',
  mac_not_running: '请先打开目标应用。',
  mac_result_unknown: '无法核验结果，请检查应用，避免重复操作。',
  mac_basic_required: '请把系统计算器切到基本模式并关闭单位转换。',
  unsupported_click: '此操作需要手动完成。',
  open_only: '该应用只支持打开。',
  invalid_tool_call: '模型未返回可用的单步动作，已停止。',
  voice_stop: '已按语音指令结束共享。',
  stopped: '共享已结束。麦克风和屏幕采集均已停止。',
}
const stopTracks = (stream) => stream?.getTracks().forEach((t) => t.stop())

// Use the screen track, never a camera. Keeping the most recent decoded
// frame bounds memory even if the remote model stalls or the tab is hidden.
export async function frameSampler(stream, fail) {
  const track = stream.getVideoTracks()[0]
  if (!track) throw Error('missing video track')
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { alpha: false })
  let lastDecoded = 0
  let closed = false,
    last = 0,
    latest,
    reader,
    video
  if ('MediaStreamTrackProcessor' in window) {
    reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader()
    void (async () => {
      while (!closed) {
        const { value, done } = await reader.read()
        if (closed) {
          value?.close()
          return
        }
        if (done) {
          fail()
          return
        }
        latest?.close()
        latest = value
        lastDecoded = performance.now()
      }
    })().catch(() => {
      if (!closed) fail()
    })
  } else {
    video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = stream
    await video.play()
  }
  return {
    take() {
      if (closed || track.readyState !== 'live' || track.muted) return
      if (latest && performance.now() - lastDecoded > 2200) return
      const source = latest || video
      if (!source || performance.now() - last < 1050) return
      const width = source.displayWidth || source.videoWidth
      const height = source.displayHeight || source.videoHeight
      if (!width || !height) return
      const scale = Math.min(1, 1440 / width, 1080 / height)
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
      last = performance.now()
      const encoded = canvas.toDataURL('image/jpeg', 0.73).split(',')[1]
      if (encoded?.length <= 665000) return encoded
      const smaller = canvas.toDataURL('image/jpeg', 0.42).split(',')[1]
      if (smaller?.length <= 665000) return smaller
      throw Error('frame too large')
    },
    close() {
      closed = true
      latest?.close()
      latest = undefined
      reader?.cancel().catch(() => {})
      if (video) {
        video.pause()
        video.srcObject = null
      }
      canvas.width = canvas.height = 1
    },
  }
}

export function livePanel({ ws, send, state, effect, idle, log, devices = navigator.mediaDevices }) {
  const el = Object.fromEntries(
    Array.from(document.querySelectorAll('[id^=live]'), (node) => [node.id.slice(4), node]),
  )
  let active = false,
    seq = 0,
    media,
    mini,
    connected = false
  const stop = (message = labels.stopped, notify = true) => {
    if (!active) return
    active = false
    seq++
    if (notify && connected) send({ type: 'live.stop' })
    connected = false
    const old = media
    media = undefined
    if (old) {
      clearTimeout(old.startTimer)
      clearTimeout(old.recordTimer)
      stopTracks(old.display)
      stopTracks(old.audio)
      old.node?.disconnect()
      old.source?.disconnect()
      old.sampler?.close()
      void old.context?.close().catch(() => {})
    }
    if (mini && !mini.closed) mini.close()
    mini = undefined
    el.Dock.append(el.Bar)
    el.Bar.hidden = true
    el.Captions.replaceChildren()
    el.Review.hidden = true
    el.Configure.hidden = false
    el.EndMain.hidden = true
    el.EndMain.disabled = false
    el.Hint.textContent = message
    el.Consent.hidden = true
    el.Answers.replaceChildren()
    el.Words.textContent = el.Effect.textContent = el.Question.textContent = el.Text.value = ''
    el.Meter.textContent = ''
    log(message)
    state(false)
  }
  const kill = () => stop()
  const selectedSpeech = () => Array.from(el.Captions.querySelectorAll('input:checked'), (b) => b.value)
  function reviewButtons() {
    el.SubmitSpeech.disabled = !media?.muted || !selectedSpeech().length
  }
  function sealSpeech() {
    if (!active || !media?.ready || media.muted) return
    media.muted = true
    for (const track of media.audio.getTracks()) track.enabled = false
    clearTimeout(media.recordTimer)
    el.Seal.disabled = true
    el.State.textContent = '已静音 · 仍在共享画面'
    el.ReviewHint.textContent = '仅勾选你的指令。现在收不到语音停止口令，结束请用按钮。'
    reviewButtons()
  }
  el.Seal.onclick = sealSpeech
  el.SubmitSpeech.onclick = () => {
    if (!media?.muted || !selectedSpeech().length) return
    send({ type: 'live.submitSpeech', ids: selectedSpeech() })
    el.SubmitSpeech.disabled = true
  }
  const interrupted = () => {
    el.Consent.hidden = true
    el.State.textContent = '已打断 · 继续聆听'
    el.Effect.textContent = '未派发的步骤已取消，已执行的步骤请在应用中核对。'
  }
  const escape = (e) => {
    if (active && e.key === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      kill()
    }
  }
  window.addEventListener('keydown', escape, true)
  el.End.onclick = el.EndMain.onclick = kill
  el.Break.onclick = () => {
    if (connected) send({ type: 'live.interrupt' })
  }
  el.Form.onsubmit = (e) => {
    e.preventDefault()
    if (!connected || !el.Text.value.trim()) return
    send({ type: 'live.text', text: el.Text.value.trim() })
    el.Words.textContent = el.Text.value.trim()
    el.Text.value = ''
  }
  const appBoxes = () => Array.from(el.Apps.querySelectorAll('input'))
  const selected = () =>
    appBoxes()
      .filter((b) => b.checked)
      .map((b) => b.value)
  function limit() {
    const n = selected().length
    el.Share.disabled = n < 1 || n > 6
    for (const box of appBoxes()) box.disabled = !box.checked && n >= 6
  }
  function renderApps(names) {
    const previous = appBoxes().length ? selected() : ['计算器', '文本编辑']
    el.Apps.replaceChildren()
    for (const name of names) {
      const label = document.createElement('label')
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.value = name
      box.checked = previous.includes(name)
      box.onchange = limit
      label.append(box, document.createTextNode(name))
      el.Apps.append(label)
    }
    limit()
  }
  el.Discover.onclick = () => {
    send({ type: 'live.catalog' })
  }
  el.Cancel.onclick = () => el.Setup.close()
  el.Configure.onclick = () => {
    if (!idle()) {
      el.Hint.textContent = '先确认或取消当前预览。'
      return
    }
    el.Setup.showModal()
  }
  el.Pop.hidden = !window.documentPictureInPicture
  el.Pop.onclick = async () => {
    if (mini) {
      const old = mini
      mini = undefined
      el.Dock.append(el.Bar)
      el.Pop.textContent = '悬浮窗'
      old.close()
      return
    }
    try {
      const child = await window.documentPictureInPicture.requestWindow({ width: 450, height: 310 })
      if (!active) {
        child.close()
        return
      }
      mini = child
      const css = child.document.createElement('link')
      css.rel = 'stylesheet'
      css.href = new URL('/style.css', location.origin).href
      child.document.head.append(css)
      child.document.body.className = 'mini'
      child.document.body.append(el.Bar)
      child.document.title = 'Skydive · 共享中'
      child.addEventListener('keydown', escape, true)
      child.addEventListener(
        'pagehide',
        () => {
          if (mini === child) {
            mini = undefined
            kill()
          }
        },
        { once: true },
      )
      el.Pop.textContent = '收回'
    } catch {
      el.Effect.textContent = '浏览器不支持悬浮窗，可在原页面操作。'
    }
  }
  function confirm(text, buttons) {
    el.Question.textContent = text
    el.Answers.replaceChildren()
    el.Consent.hidden = false
    for (const [label, click] of buttons) {
      const btn = document.createElement('button')
      btn.textContent = label
      btn.onclick = () => {
        el.Consent.hidden = true
        click()
      }
      el.Answers.append(btn)
    }
  }
  el.Share.onclick = async () => {
    const apps = selected()
    if (!idle() || !apps.length || apps.length > 6 || active) return
    const auto = el.Auto.checked
    const reviewSpeech = el.ReviewSpeech.checked
    el.Setup.close()
    const id = ++seq
    active = true
    state(true)
    el.Bar.hidden = false
    el.Configure.hidden = true
    el.EndMain.hidden = false
    el.Pop.textContent = '悬浮窗'
    el.Form.hidden = reviewSpeech
    el.Review.hidden = true
    el.Seal.disabled = false
    el.SubmitSpeech.disabled = true
    el.ReviewHint.textContent = '收音最多 30 秒。请说完后点静音，再勾选你的指令。'
    el.State.textContent = '等待浏览器授权'
    el.Hint.textContent = '跨应用请选显示器。点击浏览器的停止共享也会断开语音。'
    el.Text.disabled = true
    el.Break.disabled = true
    const m = (media = { reviewSpeech })
    m.startTimer = setTimeout(() => {
      if (id === seq) stop('等待授权或连接超时，已释放采集设备。')
    }, 120000)
    const fail = () => {
      if (id === seq) stop('媒体流已中断，已停止共享。')
    }
    try {
      // Must execute in the original click's user activation.
      const display = await devices.getDisplayMedia({
        video: { frameRate: { ideal: 4, max: 8 } },
        audio: false,
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'exclude',
      })
      if (!active || id !== seq) {
        stopTracks(display)
        return
      }
      m.display = display
      const screen = display.getVideoTracks()[0]
      screen.addEventListener('ended', fail, { once: true })
      screen.addEventListener('mute', fail, { once: true })
      const surface = screen.getSettings().displaySurface
      m.shareLabel =
        (surface === 'monitor'
          ? '显示器共享中 · 切换应用时仍会共享画面'
          : '仅共享一个窗口或标签页 · 切换应用后看不到其他窗口') + ' · 画面和声音正在发送至千问'
      el.Hint.textContent = '画面已选。正在等待麦克风授权，尚未发送媒体。'
      const sampler = await frameSampler(display, fail)
      if (id !== seq) {
        sampler.close()
        return
      }
      m.sampler = sampler
      const audio = await devices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      })
      if (!active || id !== seq) {
        stopTracks(audio)
        return
      }
      m.audio = audio
      const mic = audio.getAudioTracks()[0]
      mic.addEventListener('ended', fail, { once: true })
      mic.addEventListener('mute', fail, { once: true })
      m.context = new AudioContext({ sampleRate: 16000 })
      await m.context.audioWorklet.addModule('/pcm.js')
      if (id !== seq) return
      m.source = m.context.createMediaStreamSource(audio)
      m.node = new AudioWorkletNode(m.context, 'mono-pcm')
      m.node.port.onmessage = ({ data }) => {
        if (!active || seq !== id || !connected || !m.ready || !data) return
        if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 512000) {
          fail()
          return
        }
        try {
          ws.send(data)
          if (ws.bufferedAmount < 96000) {
            const jpeg = m.sampler.take()
            if (jpeg) send({ type: 'live.frame', jpeg })
          }
        } catch {
          fail()
        }
      }
      m.source.connect(m.node).connect(m.context.destination)
      await m.context.resume()
      if (id !== seq) return
      if ([screen, mic].some((t) => t.readyState !== 'live' || t.muted)) {
        fail()
        return
      }
      el.State.textContent = '正在连接千问'
      connected = true
      send({ type: 'live.start', apps, auto, share: true, reviewSpeech })
    } catch (e) {
      if (id === seq)
        stop(
          e.name === 'NotAllowedError'
            ? '未获得屏幕共享或麦克风权限，已退出。'
            : '无法建立音视频采集，请使用桌面版 Chrome 并检查权限。',
        )
    }
  }
  function handle(msg) {
    if (msg.type === 'consent' && active) {
      const choices = msg.labels
        .map((label, i) => [label, i])
        .filter(([label]) => /session|本会话|本次/i.test(label))
      confirm(msg.message.split('\n')[0], [
        ...choices.map(([, choice]) => [
          '仅本次会话允许',
          () => send({ type: 'consent', id: msg.id, choice }),
        ]),
        ['拒绝', () => send({ type: 'consent', id: msg.id, choice: -1 })],
      ])
      return true
    }
    if (msg.type !== 'live') return false
    if (msg.event === 'ended' && !active && msg.code === 'live_unavailable') {
      el.Discover.textContent = '读取失败，请重试'
      return true
    }
    if (msg.event === 'apps') {
      el.Discover.textContent = '刷新运行列表'
      renderApps(msg.apps)
      return true
    }
    if (!active) return true
    const m = media
    switch (msg.event) {
      case 'listening':
        clearTimeout(m.startTimer)
        el.Hint.textContent = m.shareLabel
        m.ready = true
        el.State.textContent = '正在聆听'
        el.Break.disabled = el.Text.disabled = false
        if (m.reviewSpeech) {
          el.Review.hidden = false
          m.recordTimer = setTimeout(sealSpeech, 30000)
          el.State.textContent = '正在收音 · 说完后静音'
        }
        log('实时协作已连接')
        break
      case 'frame':
        el.Meter.textContent = '已送 ' + msg.count + ' 帧'
        break
      case 'caption': {
        const label = document.createElement('label'),
          box = document.createElement('input')
        box.type = 'checkbox'
        box.value = msg.key
        box.onchange = reviewButtons
        label.append(box, document.createTextNode(msg.text))
        el.Captions.append(label)
        if (el.Captions.childElementCount > 10) el.Captions.firstChild.remove()
        el.Words.textContent = ''
        reviewButtons()
        break
      }
      case 'speechSubmitted':
        el.Review.hidden = true
        el.Captions.replaceChildren()
        el.Words.textContent = ''
        el.State.textContent = '处理中 · 麦克风已静音'
        break
      case 'speech':
        if (m.reviewSpeech) break
        el.State.textContent = '正在聆听'
        break
      case 'transcript':
        el.Words.textContent = msg.text
        break
      case 'thinking':
        el.State.textContent = '观察画面 · 第 ' + msg.step + ' 步'
        break
      case 'doing':
        el.State.textContent = '执行中'
        el.Effect.textContent = msg.label
        break
      case 'approval':
        el.State.textContent = '等待确认'
        confirm(msg.label, [
          ['确认执行', () => send({ type: 'live.approve', id: msg.id, accept: true })],
          ['取消', () => send({ type: 'live.approve', id: msg.id, accept: false })],
        ])
        break
      case 'effect':
        el.Effect.textContent = msg.label + ' · ' + msg.value
        effect(msg)
        log(msg.status === 'verified' ? '已核验一个操作' : '已派发一个操作')
        break
      case 'answer':
        el.State.textContent = m.reviewSpeech
          ? '本次口述已结束 · 仍在共享画面'
          : msg.ask
            ? '等待补充'
            : '正在聆听'
        el.Effect.textContent = msg.value ?? msg.text
        break
      case 'interrupted':
        interrupted()
        break
      case 'ended':
        stop(labels[msg.code] || '实时会话已断开，请检查模型、应用授权和窗口状态。', false)
        break
    }
    return true
  }
  return {
    enable(names) {
      el.Tools.hidden = false
      renderApps(names)
      if (!devices?.getDisplayMedia || !window.AudioWorkletNode) {
        el.Configure.disabled = true
        el.Hint.textContent = '请使用支持屏幕共享的桌面版 Chrome。'
      }
    },
    handle,
    end: kill,
    get active() {
      return active
    },
  }
}
