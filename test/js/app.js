// Configure content, animation and lighting in ar-config.json next to index.html.
;(function () {
  const CONFIG_URL = 'ar-config.json?v=26'
  const canvas = document.getElementById('canvas')
  const splash = document.getElementById('splash')
  const scanner = document.getElementById('scanner')
  const overlay = document.getElementById('loading')
  const status = document.getElementById('status')
  const startButton = document.getElementById('start-ar')
  const resumeButton = document.getElementById('resume-audio')
  const debug = new URL(location.href).searchParams.get('debug') === '1'
  const debugPanel = document.getElementById('playback-debug')
  const states = new Map()
  let audioContext = null
  let config, scene, camera, renderer, selected = null, fatal = false
  const ACQUIRE_MS = 120
  const SWITCH_GUARD_MS = 250
  let activeAttack = null
  let tapStart = null
  const tapMeshes = new WeakMap()
  let started = false
  let cameraReady = false
  let animationFrame = null
  let previousFrameTime = null
  let frameCount = 0
  let lastDebugUpdate = -Infinity

  function message(text, busy = false, error = false) {
    if (fatal) return
    status.textContent = text
    overlay.hidden = !text
    overlay.classList.toggle('busy', busy)
    overlay.classList.toggle('error', error)
  }

  function fail(error) {
    console.error(error)
    stopPlayback()
    startButton.hidden = true
    scanner.hidden = true
    if (resumeButton) resumeButton.hidden = true
    message('Error: ' + (error?.message || String(error)), false, true)
    fatal = true
  }

  function finite(value, fallback, label, min = -Infinity) {
    const result = value === undefined ? fallback : value
    if (typeof result !== 'number' || !Number.isFinite(result) || result < min) {
      throw new Error(label + ': expected a number' + (min > -Infinity ? ' of at least ' + min : ''))
    }
    return result
  }

  function boolean(value, fallback, label) {
    if (value === undefined) return fallback
    if (typeof value !== 'boolean') throw new Error(label + ': expected true or false')
    return value
  }

  function vector(value, fallback, label) {
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) {
      throw new Error(label + ': expected an object with x, y and z')
    }
    return Object.fromEntries(['x', 'y', 'z'].map(axis =>
      [axis, finite(value?.[axis], fallback[axis], label + '.' + axis)]))
  }

  function color(value, fallback, label) {
    const result = value === undefined ? fallback : value
    if (typeof result !== 'string' || !/^#[\da-f]{6}$/i.test(result)) {
      throw new Error(label + ': use a color in #ffffff format')
    }
    return result
  }

  function text(value, label) {
    if (typeof value !== 'string' || !value.trim()) throw new Error(label + ': expected a non-empty string')
    return value.trim()
  }

  function object(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(label + ': expected an object')
    }
    return value
  }

  function audioSettings(value, label) {
    if (value == null) return null
    const audio = object(value, label)
    const volume = finite(audio.volume, 1, label + '.volume', 0)
    if (volume > 1) throw new Error(label + '.volume: maximum is 1')
    return {url: text(audio.url, label + '.url'), volume}
  }

  function animationClip(value, label) {
    if ((typeof value === 'string' && value.length) || (Number.isInteger(value) && value >= 0)) return value
    throw new Error(label + ': expected a zero-based index or animation name')
  }

  function animationSequence(values, label) {
    if (values === undefined) return null
    if (!Array.isArray(values) || !values.length) throw new Error(label + ': expected a non-empty list')
    return values.map((value, index) => {
      const key = label + '[' + index + ']'
      const step = object(value, key)
      const speed = finite(step.speed, 1, key + '.speed', 0)
      const exitTime = finite(step.exitTime, 1, key + '.exitTime', 0)
      if (!speed) throw new Error(key + '.speed: expected a number greater than zero')
      if (!exitTime || exitTime > 1) throw new Error(key + '.exitTime: expected a number greater than 0 and at most 1')
      return {
        clip: animationClip(step.clip, key + '.clip'), speed, exitTime,
        blend: finite(step.blend, 0, key + '.blend', 0),
        loopDuringBlend: boolean(step.loopDuringBlend, false, key + '.loopDuringBlend'),
        audioStartTime: finite(step.audioStartTime, 0, key + '.audioStartTime', 0),
        audio: step.audio === undefined ? undefined : audioSettings(step.audio, key + '.audio'),
      }
    })
  }

  function furDetails(raw, label) {
    if (raw == null) return null
    const fur = object(raw, label)
    const vertexCount = finite(fur.vertexCount, 0, label + '.vertexCount', 1)
    if (!Number.isInteger(vertexCount) || !Array.isArray(fur.rows)) {
      throw new Error(label + ': expected an integer vertex count and a list of fur rows')
    }
    const rows = fur.rows.map((value, index) => {
      const key = label + '.rows[' + index + ']'
      const row = object(value, key)
      const start = finite(row.start, 0, key + '.start', 0)
      const count = finite(row.count, 0, key + '.count', 1)
      const tipOpacity = finite(row.tipOpacity, 1, key + '.tipOpacity', 0)
      if (!Number.isInteger(start) || !Number.isInteger(count) || start + count > vertexCount || tipOpacity > 1) {
        throw new Error(key + ': invalid vertex range or opacity')
      }
      return {start, count, tipOpacity, tipOffset: vector(row.tipOffset, {x: 0, y: 0, z: 0}, key + '.tipOffset')}
    })
    return {material: text(fur.material, label + '.material'), alphaMap: text(fur.alphaMap, label + '.alphaMap'),
      vertexCount, rows}
  }

  function validate(raw) {
    object(raw, CONFIG_URL)
    if (raw.version !== 2) throw new Error('ar-config.json: expected "version": 2')
    const mode = raw.displayMode ?? 'multiple'
    if (!['multiple', 'single'].includes(mode)) throw new Error('displayMode: use multiple or single')
    if (!Array.isArray(raw.items)) throw new Error('items: expected a list of models')
    const items = raw.items.flatMap((value, index) => {
      const label = 'items[' + index + ']'
      const item = object(value, label)
      if (!boolean(item.enabled, true, label + '.enabled')) return []
      const animation = object(item.animation ?? {}, label + '.animation')
      const animationKey = label + '.animation'
      const clip = animationClip(animation.clip ?? 0, animationKey + '.clip')
      const sequence = animationSequence(animation.sequence, animationKey + '.sequence')
      const cycleAudio = audioSettings(animation.cycleAudio, animationKey + '.cycleAudio')
      if (cycleAudio && (!sequence || animation.loop === false ||
          animation.audio || sequence.some(step => step.audio || step.audioStartTime))) {
        throw new Error(animationKey + '.cycleAudio requires a looping sequence with one soundtrack')
      }
      const attackClip = animation.attackOnTap
      const tapAttackIndex = attackClip === undefined ? -1 : sequence?.findIndex(step => step.clip === attackClip)
      if (attackClip !== undefined && !(tapAttackIndex >= 0)) {
        throw new Error(animationKey + '.attackOnTap: expected a clip from sequence')
      }
      const size = finite(item.size, 0.65, label + '.size', 0)
      if (!size) throw new Error(label + '.size must be greater than zero')
      const roughnessFloor = new Map(Object.entries(
        object(item.roughnessFloor ?? {}, label + '.roughnessFloor')
      ).map(([name, value]) => {
        const key = label + '.roughnessFloor.' + name
        const floor = finite(value, 0, key, 0)
        if (floor > 1) throw new Error(key + ': maximum is 1')
        return [name, floor]
      }))
      const keyLabel = label + '.markerKey'
      const key = item.markerKey == null ? null : object(item.markerKey, keyLabel)
      const markerKey = key && {
        intensity: finite(key.intensity, 0, keyLabel + '.intensity', 0),
        direction: vector(key.direction, {x: 0, y: -0.75, z: 1}, keyLabel + '.direction'),
      }
      if (markerKey?.intensity && !Object.values(markerKey.direction).some(Boolean)) {
        throw new Error(keyLabel + '.direction: expected a nonzero direction')
      }
      return [{
        label: item.label === undefined ? 'Model ' + (index + 1) : text(item.label, label + '.label'),
        targetJson: text(item.targetJson, label + '.targetJson'),
        modelUrl: text(item.modelUrl, label + '.modelUrl'), size,
        rotationDegrees: vector(item.rotationDegrees, {x: 90, y: 0, z: 0}, label + '.rotationDegrees'),
        offset: vector(item.offset, {x: 0, y: 0, z: 0}, label + '.offset'),
        roughnessFloor,
        diffuseFill: finite(item.diffuseFill, 0, label + '.diffuseFill', 0),
        markerKey,
        sea: item.sea && object(item.sea, label + ".sea"),
        fur: furDetails(item.fur, label + '.fur'),
        animation: {
          enabled: boolean(animation.enabled, true, label + '.animation.enabled'), clip,
          speed: finite(animation.speed, 1, label + '.animation.speed', 0),
          loop: boolean(animation.loop, true, label + '.animation.loop'),
          restartOnFound: boolean(animation.restartOnFound, false, label + '.animation.restartOnFound'),
          audio: audioSettings(animation.audio, animationKey + '.audio'),
          sequence, tapAttackIndex, cycleAudio,
        },
      }]
    })
    if (!items.length) throw new Error('No models are enabled in items (enabled: true)')
    const paths = items.map(item => new URL(item.targetJson, document.baseURI).href)
    if (new Set(paths).size !== paths.length) throw new Error('Duplicate targetJson path in items')

    const lights = object(raw.lighting ?? {}, 'lighting')
    const ambient = object(lights.ambient ?? {}, 'lighting.ambient')
    const hemi = object(lights.hemisphere ?? {}, 'lighting.hemisphere')
    const directional = lights.directional ?? [
      {color: '#ffffff', intensity: 0.8, position: {x: 1, y: 2, z: 3}},
    ]
    if (!Array.isArray(directional)) throw new Error('lighting.directional: expected a list of lights')
    return {
      displayMode: mode,
      preloadModels: boolean(raw.preloadModels, false, 'preloadModels'), items,
      lighting: {
        ambient: {
          color: color(ambient.color, '#ffffff', 'lighting.ambient.color'),
          intensity: finite(ambient.intensity, 0, 'lighting.ambient.intensity', 0),
        },
        hemisphere: {
          skyColor: color(hemi.skyColor, '#ffffff', 'lighting.hemisphere.skyColor'),
          groundColor: color(hemi.groundColor, '#666666', 'lighting.hemisphere.groundColor'),
          intensity: finite(hemi.intensity, 1.2, 'lighting.hemisphere.intensity', 0),
        },
        directional: directional.map((value, index) => {
          const key = 'lighting.directional[' + index + ']'
          const light = object(value, key)
          return {
            color: color(light.color, '#ffffff', key + '.color'),
            intensity: finite(light.intensity, 0.8, key + '.intensity', 0),
            position: vector(light.position, {x: 1, y: 2, z: 3}, key + '.position'),
            target: vector(light.target, {x: 0, y: 0, z: 0}, key + '.target'),
          }
        }),
      },
    }
  }

  async function json(path, label) {
    const url = new URL(path, document.baseURI)
    const response = await fetch(url, {cache: 'no-store'})
    if (!response.ok) throw new Error(label + ': HTTP ' + response.status + ' — ' + url.pathname)
    try { return {data: await response.json(), url} }
    catch { throw new Error(label + ': invalid JSON — ' + url.pathname) }
  }

  async function addTarget(item) {
    const {data, url} = await json(item.targetJson, item.label)
    const name = text(data.name, item.targetJson + ': name')
    if (data.type !== 'PLANAR') throw new Error(item.label + ': this template expects a planar image target')
    if (states.has(name)) throw new Error('Duplicate image target name "' + name + '". Use a unique name for each target')
    if (typeof data.imagePath !== 'string' || !data.imagePath) throw new Error(item.targetJson + ': missing imagePath')
    if (!data.properties || typeof data.properties !== 'object') throw new Error(item.targetJson + ': missing properties')
    const reference = data.resources?.luminanceImage
      ? new URL(data.resources.luminanceImage, url)
      : new URL(data.imagePath, document.baseURI)
    reference.searchParams.set('v', '26')
    data.imagePath = reference.href
    states.set(name, {name, item, data, anchor: null, content: null, mixer: null, action: null,
      tracked: false, foundAt: 0, lostAt: 0, pose: null, promise: null, error: null})
  }

  function eligible(state) {
    return state.tracked && (config.displayMode === 'multiple' || selected === state)
  }

  // XR8 can report several posters in the same camera frame. Keep the first
  // stable one until it leaves view. A lost anchor is hidden immediately.
  function selectTarget(now) {
    if (config.displayMode !== 'single' || selected?.tracked) return
    if (selected && now - selected.lostAt < SWITCH_GUARD_MS) return
    let next = null
    for (const state of states.values()) {
      if (!state.tracked || now - state.foundAt < ACQUIRE_MS) continue
      if (!next || state.foundAt < next.foundAt) next = state
    }
    selected = next
    if (!next) return
    // The attack lock belongs to the old model, including any scheduled audio.
    if (activeAttack && activeAttack !== next) {
      const previous = activeAttack
      activeAttack = null
      stopSound(previous)
      enterSequenceStep(previous, 0, false)
    }
    requestModel(next)
    refresh()
  }

  function canRetryAudio(state) {
    return (!activeAttack || state === activeAttack) &&
      state.anchor?.visible && state.action &&
      (state.sound?.status === 'blocked' || (state.sea && audioContext && audioContext.state !== 'running') || (state.cycle?.buffer && audioContext.state !== 'running'))
  }

  function refreshAudioButton() {
    if (!resumeButton) return
    resumeButton.hidden = fatal || document.hidden || ![...states.values()].some(canRetryAudio)
  }

  function startButtonPress() {
    message('')
    startButton.hidden = false
    return new Promise(resolve => {
      startButton.addEventListener('click', () => {
        if (audioContext) audioContext.resume().catch(error => console.warn('Audio unlock failed', error))
        startButton.hidden = true
        resolve(window.arFullscreenReady)
      }, {once: true})
    })
  }

  // The Unity event at the start of the first state restarts one continuous recording.
  // Use the audio clock for all poses, including the two intermediate crossfades.
  async function loadCycleAudio(state, track) {
    state.cycle = {track, buffer: null, source: null, attackSource: null, failed: false}
    const cycle = state.cycle
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext
      if (!audioContext) {
        audioContext = new AudioContext()
        audioContext.addEventListener('statechange', refreshAudioButton)
      }
      const response = await fetch(track.url, {signal: window.AbortSignal?.timeout?.(30000)})
      if (!response.ok) throw new Error('HTTP ' + response.status)
      cycle.buffer = await audioContext.decodeAudioData(await response.arrayBuffer())
      cycle.gain = audioContext.createGain()
      cycle.gain.gain.value = track.volume
      cycle.gain.connect(audioContext.destination)
    } catch (error) {
      cycle.failed = true
      cycle.buffer = null
      console.warn('Could not load cycle audio:', track.url, error)
    }
    refreshAudioButton()
  }

  // A tap jumps to a different point in the recording without rewinding the mixer.
  function recordingTime({sequence, mixer}) {
    return sequence.steps[sequence.index].cycleOffset + (mixer.time - sequence.stepStart)
  }

  function cycleSource(cycle, speed) {
    const source = audioContext.createBufferSource()
    source.buffer = cycle.buffer
    source.playbackRate.value = speed
    source.connect(cycle.gain)
    return source
  }

  function updateCycle(state, delta) {
    const {cycle, mixer, sequence} = state
    const speed = state.item.animation.speed
    if (cycle.failed) return advanceSequence(state, delta)
    if (!cycle.buffer || audioContext.state !== 'running') {
      // A pending audio permission must not lock the tap controls indefinitely.
      if (activeAttack === state) {
        stopSound(state)
        advanceSequence(state, delta)
      }
      return
    }
    if (!cycle.source) {
      if (cycle.buffer.duration < sequence.period) {
        cycle.failed = true
        console.warn('Recording is shorter than the animation cycle:', cycle.track.url)
        return advanceSequence(state, delta)
      }
      const source = cycleSource(cycle, speed)
      source.loop = true
      source.loopEnd = sequence.period
      const start = audioContext.currentTime
      if (activeAttack === state) {
        // The manual clip includes the tail normally overlapped by the idle crossfade.
        // Schedule both sources on one clock so a slow render frame cannot delay idle.
        const end = start + (sequence.nextAt - mixer.time) / speed
        const attack = cycleSource(cycle, speed)
        attack.onended = () => {
          attack.disconnect()
          if (cycle.attackSource === attack) cycle.attackSource = null
        }
        attack.start(start, recordingTime(state))
        attack.stop(end)
        cycle.attackSource = attack
        source.start(end, 0)
      } else {
        source.start(start, recordingTime(state) % sequence.period)
      }
      cycle.source = source
      cycle.origin = start - mixer.time / speed
    }
    const elapsed = audioContext.currentTime - cycle.origin
    advanceSequence(state, Math.max(0, elapsed - mixer.time / speed))
  }

  function loadSound(state, audio) {
    const element = new Audio()
    element.preload = 'auto'
    const sound = {element, track: null, status: 'silent', needsStart: false, request: null, finished: false}
    state.sound = sound
    element.addEventListener('error', () => {
      if (!sound.track || !element.error) return
      stopSound(state)
      sound.status = 'error'
      sound.error = element.error.message || 'Code ' + element.error.code
      console.warn('Could not load audio:', sound.track.url, element.error)
      refreshAudioButton()
    })
    element.addEventListener('ended', () => {
      if (element.ended && sound.status === 'playing') sound.status = 'ended'
    })
    element.addEventListener('pause', () => {
      if (!element.paused || element.ended || sound.status !== 'playing') return
      sound.status = 'blocked'
      sound.error = 'The browser paused audio playback'
      refreshAudioButton()
    })
    setSoundTrack(state, audio)
  }

  function setSoundTrack(state, audio) {
    const sound = state.sound
    if (!sound) return
    stopSound(state)

    sound.track = audio?.volume > 0 ? audio : null
    sound.status = sound.track ? 'ready' : 'silent'
    sound.needsStart = !!sound.track
    sound.finished = false
    sound.error = ''
    if (!sound.track) return

    const {element} = sound
    element.volume = audio.volume
    const src = new URL(audio.url, document.baseURI).href
    // Reuse the same element so browsers can retain its playback permission.
    if (element.src !== src || element.error) element.src = src
  }

  function stopSound(state) {
    state.sea?.pause()
    const cycle = state.cycle
    if (cycle?.attackSource) {
      cycle.attackSource.stop()
      cycle.attackSource.disconnect()
      cycle.attackSource = null
    }
    if (cycle?.source) {
      cycle.source.stop()
      cycle.source.disconnect()
      cycle.source = null
    }
    const sound = state.sound
    if (!sound) return
    if (sound.request) clearTimeout(sound.request.timeout)
    sound.request = null
    if (['playing', 'starting', 'ended'].includes(sound.status)) sound.status = 'ready'
    if (!sound.element.paused) sound.element.pause()
    sound.needsStart = !!sound.track
  }

  function restartAnimation(state) {
    state.sea?.restart(false)
    if (state.sequence) {
      enterSequenceStep(state, 0, false)
      if (state.sea) state.seaEpoch = state.mixer.time
      return
    }
    stopSound(state)
    if (state.sound) state.sound.finished = false
    state.action.reset().play()
    state.mixer.update(0)
  }

  function playSound(state) {
    const sound = state.sound
    const element = sound.element
    const sequence = state.sequence
    const speed = state.item.animation.speed
    const offset = sequence
      ? Math.max(0, (state.mixer.time - sequence.audioStartsAt) / speed)
      : state.action.time
    sound.needsStart = false
    if (Number.isFinite(element.duration) && offset >= element.duration) {
      sound.status = 'ended'
      refreshAudioButton()
      return
    }
    const request = {}
    sound.request = request
    sound.status = 'starting'

    const failure = error => {
      if (sound.request !== request) return
      stopSound(state)
      sound.needsStart = false
      sound.status = ['NotAllowedError', 'TimeoutError'].includes(error.name) ? 'blocked' : 'error'
      sound.error = error.name + (error.message ? ': ' + error.message : '')
      console.warn('Could not start audio playback:', state.item.label, error)
      refreshAudioButton()
    }

    try {
      element.playbackRate = sequence ? 1 : speed
      element.currentTime = offset
      request.timeout = setTimeout(() => failure({
        name: 'TimeoutError', message: 'Audio playback did not start',
      }), 2500)
      // A manual retry calls play() directly from the trusted click handler.
      Promise.resolve(element.play()).then(() => {
        if (sound.request !== request) return
        clearTimeout(request.timeout)
        sound.request = null
        sound.status = 'playing'
        sound.error = ''
        // Only a standalone clip follows audio buffering. The sequence follows its own clock.
        if (!sequence) {
          state.action.time = element.currentTime
          state.mixer.update(0)
        }
        refreshAudioButton()
      }, failure)
    } catch (error) {
      failure(error)
    }
  }

  function canStartSound({sound, sequence, mixer}) {
    return sound?.needsStart && !sound.finished && sound.status === 'ready' &&
      (!sequence || mixer.time >= sequence.audioStartsAt)
  }

  function updateAnimation(state, delta) {
    if (state.sea) {
      const elapsed = state.sea.clock(delta)
      const playhead = state.mixer.time - state.seaEpoch
      if (!state.sequence.finished) advanceSequence(state, Math.max(0, elapsed - playhead))
      state.sea.draw()
      return
    }
    if (state.cycle) return updateCycle(state, delta)
    if (state.sequence) {
      if (canStartSound(state)) playSound(state)
      advanceSequence(state, delta)
      if (canStartSound(state)) playSound(state)
      return
    }
    if (canStartSound(state)) {
      state.mixer.update(0)
      playSound(state)
      return
    }
    state.mixer.update(delta)
  }

  function updateDebug(timestamp) {
    if (!debug || !debugPanel || timestamp - lastDebugUpdate < 250) return
    lastDebugUpdate = timestamp
    debugPanel.hidden = false
    const lines = ['AR v26 · frame ' + frameCount]
    const gl = renderer?.getContext()
    const viewport = gl?.getParameter(gl.VIEWPORT)
    lines.push('Window ' + innerWidth + 'x' + innerHeight + ' · canvas ' + canvas.width + 'x' + canvas.height)
    if (viewport) lines.push('GL viewport ' + Array.from(viewport).join(', '))
    lines.push('Selected ' + (selected?.name ?? '—') + ' · tracked ' +
      [...states.values()].filter(s => s.tracked).map(s => s.name).join(', '))
    for (const state of states.values()) {
      if (!state.tracked && !state.content) continue
      const clip = state.action?.getClip()
      lines.push(state.name + (state.anchor?.visible ? ' · visible' : ' · out of view') +
        (activeAttack === state ? ' · tap attack' : ''))
      const step = state.sequence
        ? (state.sequence.index + 1) + '/' + state.sequence.steps.length + ' · ' : ''
      lines.push(clip ? step + clip.name + ': ' + state.action.time.toFixed(2) + ' / ' +
        clip.duration.toFixed(2) + ' s' : state.error || (state.content ? 'No animation' : 'Loading model'))
      if (state.cycle && state.sequence) {
        const {source, failed, buffer} = state.cycle
        const status = failed ? 'error' : source ? audioContext.state : buffer ? 'ready' : 'loading'
        lines.push('Cycle audio: ' + status + ' · ' + recordingTime(state).toFixed(3) + ' s')
      }
      if (state.sound) {
        const {element, track, status, error} = state.sound
        lines.push('Audio: ' + (track ? track.url + ' · ' : '') + status + ' · ' + element.currentTime.toFixed(2) + ' s' +
          (error ? ' · ' + error : ''))
      }
    }
    debugPanel.textContent = lines.join('\n')
  }

  function animate(timestamp) {
    if (fatal) return
    animationFrame = window.requestAnimationFrame(animate)
    if (document.hidden) {
      previousFrameTime = null
      return
    }
    const delta = previousFrameTime == null ? 0 : (timestamp - previousFrameTime) / 1000
    previousFrameTime = timestamp
    frameCount++
    selectTarget(timestamp)
    const attacking = activeAttack
    for (const state of states.values()) {
      if (attacking && state !== attacking) continue
      if (state.anchor?.visible && state.mixer) updateAnimation(state, delta)
      else if (state === attacking) advanceSequence(state, delta)
    }
    updateDebug(timestamp)
  }

  function stopPlayback() {
    if (animationFrame !== null) window.cancelAnimationFrame(animationFrame)
    animationFrame = null
    previousFrameTime = null
    tapStart = null
    if (activeAttack) {
      const state = activeAttack
      activeAttack = null
      enterSequenceStep(state, 0, false)
    }
    for (const state of states.values()) stopSound(state)
  }

  function refresh() {
    if (!scene || !cameraReady || fatal) return
    splash.hidden = true
    document.documentElement.classList.add('ar-running')
    const active = [...states.values()].filter(eligible)
    scanner.hidden = active.length > 0
    for (const state of states.values()) {
      if (!state.anchor) continue
      state.anchor.visible = eligible(state) && !!state.content
      if (!state.anchor.visible) stopSound(state)
    }
    refreshAudioButton()
    const pending = active.filter(state => state.promise && !state.content && !state.error)
    if (pending.length) message('Loading: ' + pending.map(s => s.item.label).join(', ') + '…', true)
    else if (active.some(state => state.content)) message('')
    else if (active.some(state => state.error)) {
      const state = active.find(s => s.error)
      message(state.item.label + ': ' + state.error + '. Fix the file and reload the page', false, true)
    } else message('')
  }

  function applyPose(state) {
    if (!state.anchor || !state.pose) return
    const pose = state.pose
    const shorter = Math.min(pose.scaledWidth || 1, pose.scaledHeight || 1)
    state.anchor.position.copy(pose.position)
    state.anchor.quaternion.copy(pose.rotation)
    state.anchor.scale.setScalar(pose.scale ?? 1)
    if (state.markerKeyWorld) {
      state.markerKeyWorld.copy(state.markerKeyLocal).applyQuaternion(state.anchor.quaternion)
    }
    if (state.content) {
      state.content.scale.setScalar(shorter * state.item.size)
      const offset = state.item.offset
      state.content.position.set(shorter * offset.x, shorter * offset.y, shorter * offset.z)
    }
  }

  function modelBounds(root) {
    root.updateMatrixWorld(true)
    const bounds = new THREE.Box3()
    const meshBounds = new THREE.Box3()
    const vertex = new THREE.Vector3()
    root.traverse(mesh => {
      const geometry = mesh.geometry
      if (!geometry) return
      if (!mesh.isSkinnedMesh) {
        if (!geometry.boundingBox) geometry.computeBoundingBox()
        bounds.union(meshBounds.copy(geometry.boundingBox).applyMatrix4(mesh.matrixWorld))
        return
      }

      // Three.js r128 uses undeformed vertices for Box3 and frustum culling.
      // Measure the skinned pose once so the rig and mesh sizes agree.
      mesh.frustumCulled = false
      const positions = geometry.getAttribute('position')
      for (let index = 0; index < positions.count; index++) {
        vertex.fromBufferAttribute(positions, index)
        mesh.boneTransform(index, vertex)
        bounds.expandByPoint(vertex.applyMatrix4(mesh.matrixWorld))
      }
    })
    return bounds
  }

  function applyFurDetails(root, state, alphaMap) {
    const {fur} = state.item
    const meshes = []
    root.traverse(mesh => { if (mesh.material?.name === fur.material) meshes.push(mesh) })
    const [mesh] = meshes
    const positions = mesh?.geometry?.getAttribute('position')
    const colors = mesh?.geometry?.getAttribute('color')
    if (meshes.length !== 1 || positions?.count !== fur.vertexCount || colors?.itemSize !== 4 ||
        !mesh.material.map || !mesh.material.vertexColors) {
      console.warn(state.item.label + ': fur settings do not match this model')
      alphaMap.dispose()
      return
    }

    const baseMap = mesh.material.map
    alphaMap.flipY = baseMap.flipY
    alphaMap.wrapS = baseMap.wrapS
    alphaMap.wrapT = baseMap.wrapT
    alphaMap.minFilter = baseMap.minFilter
    alphaMap.magFilter = baseMap.magFilter
    for (const {start, count, tipOffset, tipOpacity} of fur.rows) {
      let minY = Infinity
      let maxY = -Infinity
      const end = start + count
      for (let i = start; i < end; i++) {
        minY = Math.min(minY, positions.getY(i))
        maxY = Math.max(maxY, positions.getY(i))
      }
      if (maxY === minY) continue
      for (let i = start; i < end; i++) {
        // Preserve the roots and stagger just the tips of the selected cards.
        const t = (maxY - positions.getY(i)) / (maxY - minY)
        const weight = t * t * (3 - 2 * t)
        positions.setXYZ(i, positions.getX(i) + tipOffset.x * weight,
          positions.getY(i) + tipOffset.y * weight, positions.getZ(i) + tipOffset.z * weight)
        const opacity = colors.getW(i) * (1 + (tipOpacity - 1) * weight)
        colors.setW(i, colors.normalized ? Math.round(opacity) : opacity)
      }
    }
    positions.needsUpdate = true
    colors.needsUpdate = true
    state.furMaterial = mesh.material
    state.furAlphaMap = alphaMap
  }

  function applyMaterialSettings(root, state) {
    const {roughnessFloor, diffuseFill, markerKey} = state.item
    const keyIntensity = markerKey?.intensity ?? 0
    const keyDirection = state.markerKeyWorld ?? new THREE.Vector3(0, 0, 1)
    root.traverse(mesh => {
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const material of materials) {
        if (!material?.isMeshStandardMaterial) continue
        const floor = roughnessFloor.get(material.name) || 0
        const furAlpha = material === state.furMaterial ? state.furAlphaMap : null
        // Opt in per glTF material. RGB is the linear rim colour, W is the
        // Fresnel size from the original Unity graph.
        const rim = material.userData.arFresnel
        const useRim = Array.isArray(rim) && rim.length === 4 && rim.every(Number.isFinite)
        if (!floor && !diffuseFill && !keyIntensity && !furAlpha && !useRim) continue
        if (furAlpha || useRim) {
          material.customProgramCacheKey = () => 'marker-material' +
            (furAlpha ? '-fur-alpha' : '') + (useRim ? '-fresnel' : '')
        }
        if (useRim) {
          if (material.map) material.map.anisotropy = 4
        }

        material.onBeforeCompile = shader => {
          shader.uniforms.arRoughnessFloor = {value: floor}
          shader.uniforms.arDiffuseFill = {value: diffuseFill}
          shader.uniforms.arMarkerKeyIntensity = {value: keyIntensity}
          shader.uniforms.arMarkerKeyDirection = {value: keyDirection}
          shader.fragmentShader = shader.fragmentShader.replace(
            '#include <common>',
            '#include <common>\n' +
            'uniform float arRoughnessFloor;\n' +
            'uniform float arDiffuseFill;\n' +
            'uniform float arMarkerKeyIntensity;\n' +
            'uniform vec3 arMarkerKeyDirection;'
          ).replace(
            '#include <roughnessmap_fragment>',
            '#include <roughnessmap_fragment>\n' +
            'roughnessFactor = mix(arRoughnessFloor, 1.0, roughnessFactor);'
          ).replace(
            '#include <lights_fragment_begin>',
            '#include <lights_fragment_begin>\n' +
            '#if defined( RE_IndirectDiffuse )\n' +
            'irradiance += getAmbientLightIrradiance( vec3( arDiffuseFill ) );\n' +
            // Soften the light's falloff on the sides and leave specular response unchanged.
            'vec3 arViewKey = transformDirection( arMarkerKeyDirection, viewMatrix );\n' +
            'float arKeyDiffuse = smoothstep( -0.15, 1.0, dot( normal, arViewKey ) );\n' +
            'irradiance += getAmbientLightIrradiance( vec3( arMarkerKeyIntensity * arKeyDiffuse ) );\n#endif'
          )
          if (useRim) {
            shader.uniforms.arFresnel = {value: new THREE.Vector4(...rim)}
            shader.fragmentShader = shader.fragmentShader.replace(
              '#include <common>', '#include <common>\nuniform vec4 arFresnel;'
            ).replace(
              '#include <aomap_fragment>',
              '#include <aomap_fragment>\n' +
              'float arEdge = 1.0 - saturate( dot( geometryNormal, geometry.viewDir ) );\n' +
              'float arRim = pow( arFresnel.w * pow( arEdge, 1.8 ), 1.0 - arFresnel.w );\n' +
              'totalEmissiveRadiance += arFresnel.rgb * ( arRim * diffuseColor.a );'
            )
          }
          if (furAlpha) {
            shader.uniforms.arFurAlpha = {value: furAlpha}
            shader.fragmentShader = shader.fragmentShader.replace(
              '#include <common>', '#include <common>\nuniform sampler2D arFurAlpha;'
            ).replace(
              '#include <map_fragment>',
              '#include <map_fragment>\ndiffuseColor.a = opacity * texture2D( arFurAlpha, vUv ).r;'
            )
          }
        }
      }
    })
  }

  function prepareModel(gltf, state, furAlpha = null) {
    if (furAlpha) applyFurDetails(gltf.scene, state, furAlpha)
    if (state.item.markerKey?.intensity) {
      const {x, y, z} = state.item.markerKey.direction
      state.markerKeyLocal = new THREE.Vector3(x, y, z).normalize()
      state.markerKeyWorld = state.markerKeyLocal.clone()
    }
    applyMaterialSettings(gltf.scene, state)
    const orientation = new THREE.Group()
    const r = state.item.rotationDegrees
    orientation.rotation.set(...['x', 'y', 'z'].map(axis => THREE.MathUtils.degToRad(r[axis])))
    orientation.add(gltf.scene)
    const bounds = modelBounds(orientation)
    if (state.item.sea) {
      // Place the Unity waterline on the marker. Submerged geometry extends below it.
      // The water disc stays centered instead of following the moving head.
      bounds.min.set(-3.216, -3.216, -0.33)
      bounds.max.set(3.216, 3.216, 3.58)
    }
    if (bounds.isEmpty()) throw new Error('The model has no visible geometry')
    const size = bounds.getSize(new THREE.Vector3())
    const longest = Math.max(size.x, size.y, size.z)
    if (!Number.isFinite(longest) || longest <= 0) throw new Error('Invalid model size')
    const center = bounds.getCenter(new THREE.Vector3())
    const fitted = new THREE.Group()
    fitted.scale.setScalar(1 / longest)
    fitted.position.set(-center.x / longest, -center.y / longest, -bounds.min.z / longest)
    fitted.add(orientation)
    const result = new THREE.Group()
    result.add(fitted)
    prepareAnimation(gltf, state)
    if (state.item.sea) {
      state.sea = window.createSeaScene(gltf.scene, state, audioContext)
      state.seaEpoch = state.mixer.time
      state.sea.draw()
    }
    return result
  }

  function findClip(clips, clip) {
    return typeof clip === 'number' ? clips[clip] : THREE.AnimationClip.findByName(clips, clip)
  }

  function prepareAnimation(gltf, state) {
    const settings = state.item.animation
    if (!settings.enabled) return
    const clips = gltf.animations || []
    if (settings.sequence) {
      const mixer = state.mixer = new THREE.AnimationMixer(gltf.scene)
      const steps = settings.sequence.map(step => {
        const clip = findClip(clips, step.clip)
        if (!(clip?.duration > 0)) throw new Error('Animation not found: “' + step.clip + '”')
        // The same imported clip can represent distinct Unity states with different speeds.
        const stateClip = new THREE.AnimationClip(clip.name, clip.duration, clip.tracks, clip.blendMode)
        // Unity can wrap the outgoing clip before its crossfade finishes.
        const action = mixer.clipAction(stateClip)
        if (step.loopDuringBlend) action.setLoop(THREE.LoopRepeat, Infinity)
        else {
          action.setLoop(THREE.LoopOnce, 1)
          action.clampWhenFinished = true
        }
        return {...step, action, duration: clip.duration / step.speed}
      })
      let period = 0
      for (const step of steps) {
        step.cycleOffset = period
        period += step.duration * step.exitTime
      }
      state.sequence = {steps, period, index: -1, outgoing: null, finished: false}
      enterSequenceStep(state, 0, false)
      return
    }

    if (!clips.length) return
    const clip = findClip(clips, settings.clip)
    if (!clip) {
      console.warn(state.item.label + ': animation "' + settings.clip + '" was not found. The model will remain static')
      return
    }
    state.mixer = new THREE.AnimationMixer(gltf.scene)
    state.mixer.timeScale = settings.speed
    state.action = state.mixer.clipAction(clip)
    state.action.setLoop(settings.loop ? THREE.LoopRepeat : THREE.LoopOnce, settings.loop ? Infinity : 1)
    state.action.clampWhenFinished = !settings.loop
    state.action.play()
    if (state.sound) {
      state.mixer.addEventListener('loop', () => stopSound(state))
      state.mixer.addEventListener('finished', () => {
        state.sound.finished = true
        stopSound(state)
      })
    }
  }

  function enterSequenceStep(state, index, blend) {
    const {sequence, mixer, action: previousAction} = state
    const step = sequence.steps[index]
    const previousStep = sequence.steps[sequence.index]
    const last = index === sequence.steps.length - 1 && !state.item.animation.loop
    const duration = step.duration * (last || activeAttack === state ? 1 : step.exitTime)

    sequence.outgoing?.stop()
    sequence.outgoing = null
    sequence.index = index
    sequence.stepStart = mixer.time
    sequence.nextAt = mixer.time + duration
    sequence.finished = false
    state.action = step.action.reset().setEffectiveTimeScale(step.speed).setEffectiveWeight(1).play()
    const fade = blend ? Math.min(previousStep.blend, duration) : 0
    if (fade > 0 && previousAction !== state.action) {
      state.action.crossFadeFrom(previousAction, fade, false)
      sequence.outgoing = previousAction
      sequence.blendEnd = mixer.time + fade
    } else if (previousAction && previousAction !== state.action) {
      previousAction.stop()
    }

    // Omit audio on an intermediate step to keep playing the same track.
    if (step.audio !== undefined || index === 0) {
      // The cue is in clip seconds. The mixer clock already follows the sequence speed.
      sequence.audioStartsAt = mixer.time + step.audioStartTime / step.speed
      setSoundTrack(state, step.audio)
    }
    mixer.update(0)
  }

  function advanceSequence(state, delta) {
    const {sequence, mixer} = state
    let remaining = delta * state.item.animation.speed
    while (remaining > 0 && !sequence.finished) {
      const untilExit = sequence.nextAt - mixer.time
      if (remaining < untilExit) {
        mixer.update(remaining)
        remaining = 0
      } else {
        mixer.update(untilExit)
        remaining -= untilExit
        const next = sequence.index + 1
        if (activeAttack === state) {
          activeAttack = null
          enterSequenceStep(state, 0, false)
          refreshAudioButton()
        } else if (next < sequence.steps.length || state.item.animation.loop) {
          enterSequenceStep(state, next % sequence.steps.length, true)
        } else {
          sequence.finished = true
          if (state.sound) state.sound.finished = true
          // Sea Troll holds the last submerged pose with its ambient loop.
          if (!state.sea) stopSound(state)
        }
      }
      if (sequence.outgoing && mixer.time >= sequence.blendEnd) {
        sequence.outgoing.stop()
        sequence.outgoing = null
      }
    }
  }

  function skinnedTapMesh(mesh) {
    const source = mesh.geometry
    const positions = source.getAttribute('position')
    let proxy = tapMeshes.get(mesh)
    if (!proxy) {
      const geometry = new THREE.BufferGeometry()
      geometry.setIndex(source.index)
      geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions.count * 3), 3))
      geometry.groups = source.groups
      geometry.setDrawRange(source.drawRange.start, source.drawRange.count)
      proxy = new THREE.Mesh(geometry, mesh.material)
      tapMeshes.set(mesh, proxy)
    }

    // Three.js r128 raycasts skinned meshes in their bind pose. Skin just the vertices used for picking.
    const vertex = new THREE.Vector3()
    const deformed = proxy.geometry.getAttribute('position')
    for (let i = 0; i < positions.count; i++) {
      vertex.fromBufferAttribute(positions, i)
      mesh.boneTransform(i, vertex)
      deformed.setXYZ(i, vertex.x, vertex.y, vertex.z)
    }
    proxy.geometry.computeBoundingSphere()
    proxy.matrixWorld.copy(mesh.matrixWorld)
    return proxy
  }

  function tapAttack(x, y) {
    if (fatal || document.hidden || !camera || activeAttack) return
    const {left, top, width, height} = canvas.getBoundingClientRect()
    if (!width || !height || x < left || y < top || x > left + width || y > top + height) return
    const raycaster = new THREE.Raycaster()
    camera.updateWorldMatrix(true, false)
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
    raycaster.setFromCamera({x: (x - left) / width * 2 - 1, y: 1 - (y - top) / height * 2}, camera)

    let target = null
    let distance = Infinity
    for (const state of states.values()) {
      const {tapAttackIndex, speed} = state.item.animation
      if (!state.anchor?.visible || !state.sequence || tapAttackIndex < 0 || !speed ||
          (state.sea ? !state.sequence.finished : state.sequence.index === tapAttackIndex)) continue
      state.anchor.updateMatrixWorld(true)
      const hits = []
      state.content.traverseVisible(mesh => {
        if (!mesh.isMesh || mesh.userData.skipTap || !camera.layers.test(mesh.layers)) return
        const pickMesh = mesh.isSkinnedMesh ? skinnedTapMesh(mesh) : mesh
        pickMesh.raycast(raycaster, hits)
      })
      for (const hit of hits) {
        if (hit.distance < distance) {
          distance = hit.distance
          target = state
        }
      }
    }
    if (!target) return

    if (target.sea) {
      if (audioContext && audioContext.state !== 'running') audioContext.resume().catch(console.warn)
      target.sea.restart(true)
      target.seaEpoch = target.mixer.time
      enterSequenceStep(target, target.item.animation.tapAttackIndex, false)
      updateAnimation(target, 0)
      refreshAudioButton()
      return
    }
    activeAttack = target
    for (const state of states.values()) {
      if (state !== target || state.cycle) stopSound(state)
    }
    enterSequenceStep(target, target.item.animation.tapAttackIndex, false)
    if (target.cycle) {
      if (audioContext && audioContext.state !== 'running') {
        audioContext.resume().catch(error => console.warn('Audio unlock failed', error))
      }
      updateCycle(target, 0)
    }
    if (canStartSound(target)) playSound(target)
    refreshAudioButton()
  }

  function movedAwayFromTap({clientX, clientY}) {
    return Math.hypot(clientX - tapStart.x, clientY - tapStart.y) > 12
  }

  canvas.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return
    // A press that started during an attack cannot become a new tap when it ends.
    tapStart = activeAttack ? null : {id: event.pointerId, x: event.clientX, y: event.clientY}
  })
  canvas.addEventListener('pointermove', event => {
    if (tapStart?.id === event.pointerId && movedAwayFromTap(event)) tapStart = null
  })
  canvas.addEventListener('pointercancel', event => {
    if (tapStart?.id === event.pointerId) tapStart = null
  })
  canvas.addEventListener('pointerup', event => {
    if (tapStart?.id !== event.pointerId) return
    const isTap = !movedAwayFromTap(event)
    tapStart = null
    if (isTap) tapAttack(event.clientX, event.clientY)
  })

  let draco = null
  function requestModel(state) {
    if (state.promise) return state.promise
    const model = new Promise((resolve, reject) => {
      const loader = new THREE.GLTFLoader()
      if (THREE.DRACOLoader) {
        if (!draco) {
          draco = new THREE.DRACOLoader()
          draco.setDecoderPath('https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/libs/draco/gltf/')
        }
        loader.setDRACOLoader(draco)
      }
      loader.load(state.item.modelUrl, resolve, undefined, reject)
    })
    const furAlpha = state.item.fur
      ? new THREE.TextureLoader().loadAsync(state.item.fur.alphaMap).catch(error => {
        console.warn(state.item.label + ': could not load the fur opacity map', error)
        return null
      })
      : null
    state.promise = Promise.all([model, furAlpha]).then(async ([gltf, alphaMap]) => {
      const content = prepareModel(gltf, state, alphaMap)
      if (state.sea) await state.sea.ready
      state.content = content
      if (state.anchor) state.anchor.add(state.content)
      applyPose(state)
    }).catch(error => {
      console.error(state.item.label, error)
      state.error = 'Could not load ' + state.item.modelUrl + ' (' + (error?.message || String(error)) + ')'
    }).finally(refresh)
    refresh()
    return state.promise
  }

  function found(detail) {
    const state = states.get(detail.name)
    if (!state || fatal) return
    // Copy the values because the engine may reuse the event detail objects.
    state.pose = {
      position: {x: detail.position.x, y: detail.position.y, z: detail.position.z},
      rotation: {x: detail.rotation.x, y: detail.rotation.y, z: detail.rotation.z, w: detail.rotation.w},
      scale: detail.scale,
      scaledWidth: detail.scaledWidth, scaledHeight: detail.scaledHeight}
    if (!state.tracked) {
      // Short tracking gaps resume at the same instant, a fresh visit starts in Idle.
      if (state.sea && performance.now() - state.lostAt > 1500) restartAnimation(state)
      state.tracked = true
      state.foundAt = performance.now()
      if (state.item.animation.restartOnFound && state.action && activeAttack !== state) {
        restartAnimation(state)
      }
    }
    applyPose(state)
    if (eligible(state)) requestModel(state)
    refresh()
  }

  function lost(detail) {
    const state = states.get(detail?.name)
    if (!state?.tracked) return
    state.tracked = false
    state.lostAt = performance.now()
    if (selected === state) tapStart = null
    refresh()
  }

  function lights() {
    const lightConfig = config.lighting
    if (lightConfig.ambient.intensity) {
      scene.add(new THREE.AmbientLight(lightConfig.ambient.color, lightConfig.ambient.intensity))
    }
    if (lightConfig.hemisphere.intensity) {
      const h = lightConfig.hemisphere
      scene.add(new THREE.HemisphereLight(h.skyColor, h.groundColor, h.intensity))
    }
    for (const item of lightConfig.directional) {
      if (!item.intensity) continue
      const light = new THREE.DirectionalLight(item.color, item.intensity)
      light.position.set(item.position.x, item.position.y, item.position.z)
      light.target.position.set(item.target.x, item.target.y, item.target.z)
      scene.add(light, light.target)
    }
  }

  let sizeObserver
  function resize() {
    const {clientWidth, clientHeight} = canvas
    if (!clientWidth || !clientHeight) return
    if (canvas.width === clientWidth && canvas.height === clientHeight) return
    // XR8 observes the backing buffer and updates its camera intrinsics.
    // Its projection matrix must stay calibrated to the live camera.
    if (renderer) {
      renderer.setSize(clientWidth, clientHeight, false)
      return
    }
    if (canvas.width !== clientWidth) canvas.width = clientWidth
    if (canvas.height !== clientHeight) canvas.height = clientHeight
  }

  function syncViewport() {
    if (!renderer) return
    const gl = renderer.getContext()
    renderer.setScissorTest(false)
    renderer.setViewport(0, 0, canvas.width, canvas.height)
    // XR8 shares the context and can change GL state outside the Three.js cache.
    gl.disable(gl.SCISSOR_TEST)
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight)
  }

  async function start() {
    if (started) return
    started = true
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('Open the page over HTTPS or on localhost to use the camera')
      }
      if (!window.THREE?.GLTFLoader) throw new Error('Could not load Three.js or GLTFLoader. Check your connection and index.html')
      message('Loading settings…', true)
      config = validate((await json(CONFIG_URL, 'Settings')).data)
      message('Loading image targets…', true)
      for (const item of config.items) await addTarget(item)
      if (typeof Audio === 'function') {
        for (const state of states.values()) {
          const {enabled, speed, audio, sequence, cycleAudio} = state.item.animation
          if (enabled && speed > 0 && cycleAudio?.volume > 0) {
            loadCycleAudio(state, cycleAudio)
            continue
          }
          const firstTrack = sequence ? sequence.find(step => step.audio?.volume > 0)?.audio : audio
          if (enabled && speed > 0 && firstTrack?.volume > 0) loadSound(state, firstTrack)
        }
      }
      await startButtonPress()
      if (fatal) return
      if (config.preloadModels) {
        message('Loading models…', true)
        await Promise.all([...states.values()].map(requestModel))
        if ([...states.values()].every(s => s.error)) {
          throw new Error([...states.values()].map(s => s.item.label + ': ' + s.error).join('; '))
        }
      }
      XR8.XrController.configure({disableWorldTracking: true, imageTargetData: [...states.values()].map(s => s.data)})
      XR8.addCameraPipelineModules([
        {
          name: 'museum-canvas-size',
          onAttach() {
            resize()
            if (window.ResizeObserver) {
              sizeObserver = new ResizeObserver(resize)
              sizeObserver.observe(canvas)
            }
            window.addEventListener('resize', resize)
            window.visualViewport?.addEventListener('resize', resize)
          },
          onDeviceOrientationChange() { window.requestAnimationFrame(resize) },
          onDetach() {
            sizeObserver?.disconnect()
            sizeObserver = null
            window.removeEventListener('resize', resize)
            window.visualViewport?.removeEventListener('resize', resize)
          },
        },
        XR8.GlTextureRenderer.pipelineModule(),
        XR8.Threejs.pipelineModule(),
        XR8.XrController.pipelineModule(),
        {
          name: 'museum-image-models',
          onStart() {
            const xrScene = XR8.Threejs.xrScene()
            scene = xrScene.scene
            camera = xrScene.camera
            renderer = xrScene.renderer
            resize()
            syncViewport()
            // Three.js r128 needs an explicit conversion for display.
            xrScene.renderer.outputEncoding = THREE.sRGBEncoding
            lights()
            for (const state of states.values()) {
              state.anchor = new THREE.Group()
              state.anchor.name = 'target:' + state.name
              state.anchor.visible = false
              if (state.content) state.anchor.add(state.content)
              scene.add(state.anchor)
              applyPose(state)
            }
            refresh()
            if (animationFrame === null) animationFrame = window.requestAnimationFrame(animate)
          },
          onCanvasSizeChange: syncViewport,
          onVideoSizeChange: syncViewport,
          onDetach() {
            cameraReady = false
            renderer = null
            selected = null
            for (const state of states.values()) {
              state.tracked = false
              if (state.anchor) state.anchor.visible = false
            }
            scanner.hidden = true
            stopPlayback()
          },
          onCameraStatusChange({status: cameraStatus, reason}) {
            if (cameraStatus === 'requesting') message('Allow camera access to continue…', true)
            if (cameraStatus === 'hasVideo' || cameraStatus === 'hasSessionWebXr') {
              cameraReady = true
              message('Preparing image tracking…', true)
              refresh()
            }
            if (cameraStatus === 'failed') fail(new Error(reason === 'DENY_CAMERA'
              ? 'Camera access is blocked. Allow it in your browser settings and reload'
              : 'Could not open the camera: ' + (reason || 'UNKNOWN')))
          },
          onException: fail,
          listeners: [
            {event: 'reality.imagescanning', process: refresh},
            {event: 'reality.imagefound', process: ({detail}) => found(detail)},
            {event: 'reality.imageupdated', process: ({detail}) => found(detail)},
            {event: 'reality.imagelost', process: ({detail}) => lost(detail)},
          ],
        },
      ])
      message('Starting camera…', true)
      resize()
      await XR8.run({canvas, allowedDevices: XR8.XrConfig.device().ANY})
    } catch (error) { fail(error) }
  }

  document.addEventListener('fullscreenchange', resize)
  document.addEventListener('webkitfullscreenchange', resize)
  document.addEventListener('visibilitychange', () => {
    previousFrameTime = null
    if (document.hidden) {
      for (const state of states.values()) stopSound(state)
    }
    refreshAudioButton()
  })
  resumeButton?.addEventListener('click', () => {
    for (const state of states.values()) {
      if (!canRetryAudio(state)) continue
      if (state.cycle || state.sea) {
        audioContext.resume().catch(error => console.warn('Could not resume audio', error))
        continue
      }
      if (!state.sequence) restartAnimation(state)
      playSound(state)
    }
    refreshAudioButton()
  })
  document.getElementById('xr-engine')?.addEventListener('error', () => fail(new Error('Could not load the AR engine')))
  if (window.XR8) start()
  else window.addEventListener('xrloaded', start, {once: true})
})()
