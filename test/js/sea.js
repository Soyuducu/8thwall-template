// Local Y-up units of Sea_Troll_animation_02. Keep the waterline independent
// of the rig: the face crosses it twice in Base.
window.createSeaScene = function (root, state, context) {
  const {steps} = state.sequence
  const duration = steps[1].duration
  const rise = steps[0].duration * steps[0].exitTime
  const audio = state.item.sea
  const cues = [
    ['water', .084154285], ['roar', .19387072], ['roar', .34310457],
    ['roar', .55629575], ['water', .7908061],
  ]
  const sources = []
  let origin = null, baseStart = rise
  const buffers = {}
  function pause() {
    for (const node of sources.splice(0)) {
      node.stop()
      node.disconnect()
    }
    origin = null
  }

  // Seek every active sound on reacquisition. Future cues share one audio
  // clock; no timers survive a marker switch or a backgrounded page.
  function play(key, when, loop = false) {
    const buffer = buffers[key]
    if (!buffer) return
    const now = context.currentTime
    const offset = Math.max(0, now - when)
    if (!loop && offset >= buffer.duration) return
    const source = context.createBufferSource()
    source.buffer = buffer
    source.loop = loop
    source.connect(context.destination)
    source.start(Math.max(now, when), offset % buffer.duration)
    sources.push(source)
  }
  const ready = context && Promise.all(Object.entries(audio).map(async ([key, url]) => {
    try {
      const r = await fetch(url, {signal: window.AbortSignal?.timeout?.(15000)})
      if (!r.ok) throw Error('HTTP ' + r.status)
      buffers[key] = await context.decodeAudioData(await r.arrayBuffer())
    } catch (e) {
      console.warn('Sea Troll audio unavailable', key, e)
    }
  }))
  let loaded = !context
  if (ready) ready.then(() => { loaded = true })
  let elapsed = 0
  function clock(delta) {
    if (loaded && context?.state === 'running') {
      if (origin === null) {
        origin = context.currentTime - elapsed
        play('background', origin, true)
        for (const [key, t] of cues) play(key, origin + baseStart + duration * t)
      }
      elapsed = Math.max(elapsed, context.currentTime - origin)
    } else {
      if (origin !== null) pause()
      elapsed += delta
    }
    return elapsed
  }
  function restart(replay) {
    pause()
    baseStart = replay ? 0 : rise
    elapsed = 0
  }

  const radius = 2.72, depth = 3.61
  const uniforms = {time: {value: 0}, impact: {value: new THREE.Vector2(-4, -4)}}
  const vertexShader = `
    uniform float time;
    varying vec3 p;
    void main() {
      p = position;
      #ifdef SURFACE
        float edge = 1.0 - smoothstep(2.25, 2.72, length(p.xz));
        p.y += edge * (.029*sin(5.*p.x + 3.*p.z + time*1.7)
                    + .020*cos(6.*p.z - time*2.1 + sin(p.x*3.)));
      #endif
      gl_Position = projectionMatrix * modelViewMatrix * vec4(p,1.);
    }`
  const fragmentShader = `
    varying vec3 p;
    uniform float time;
    uniform vec2 impact;
    float ring(float age,float r) {
      float d = r - .84 - age*1.08;
      return step(0.,age) * (1. - smoothstep(.12,1.65,age)) *
          exp(-6.*abs(d)) * (.55+.45*cos(32.*d));
    }
    void main() {
      float t = time * .57;
      vec2 q = p.xz * 4.1 + p.y * vec2(1.5, 2.5);
      q += .63*sin(q.yx*1.17+t) + .29*sin(2.1*q+t*1.25);
      float wave = sin(q.x+t) + cos(q.y-t) + .52*sin(q.y*2.7+q.x-t*1.7);
      float caustic = pow(max(0., 1.-.5*abs(wave)), 6.);
      float r = length(p.xz);
      vec3 col;
      float opacity;
      #ifdef SURFACE
        float foam = ring(impact.x,r) + ring(impact.y,r);
        float glint = smoothstep(1.73,2.38,wave);
        float rim = smoothstep(2.61,2.72,r);
        col = mix(vec3(.008,.105,.18), vec3(.053,.46,.55), .5+.18*wave);
        col += vec3(.53,.84,.92)*(.19*caustic+glint+.74*foam+.45*rim);
        opacity = .38 + .34*glint + .53*foam + .3*rim;
      #elif defined(WALL)
        float light = smoothstep(-3.61,0.,p.y);
        col = mix(vec3(.002,.035,.077),vec3(.018,.27,.36),light);
        col += (.021+.055*light)*caustic;
        opacity = .63 - .35*light;
      #else
        col = vec3(.025,.072,.084)*(.72+.13*wave+.8*caustic);
        opacity = 1.;
      #endif
      gl_FragColor=vec4(col,clamp(opacity,0.,1.));
      #include <encodings_fragment>
    }`
  function waterMesh(geometry, type, order) {
    const transparent = type !== 'BED'
    const mat = new THREE.ShaderMaterial({
      uniforms, vertexShader, fragmentShader, defines: {[type]: 1},
      transparent, depthWrite: !transparent, side: THREE.DoubleSide,
    })
    const mesh = new THREE.Mesh(geometry, mat)
    mesh.name = 'Sea_' + type
    mesh.renderOrder = order
    root.add(mesh)
    return mesh
  }
  const surface = new THREE.RingGeometry(.001, radius, 80, 26)
  surface.rotateX(-Math.PI/2)
  waterMesh(surface, 'SURFACE', 2)
  const side = new THREE.CylinderGeometry(radius, radius, depth, 80, 1, true)
  side.translate(0, -depth/2, 0)
  waterMesh(side, 'WALL', 1)
  const sand = new THREE.CircleGeometry(radius, 80)
  sand.rotateX(-Math.PI/2)
  sand.translate(0, -depth, 0)
  waterMesh(sand, 'BED', 0)
  // The two closely spaced events per Unity splash form two spray layers.
  const bursts = [.08175181,.08461026,.7883212,.7908061].map(f => f*duration)
  const drops = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 0),
    new THREE.MeshBasicMaterial({color: 0xc6f6ff, transparent: true, opacity: .8, depthWrite: false}), 144)
  drops.frustumCulled = false
  drops.renderOrder = 3
  drops.name = 'Sea_Spray'
  drops.raycast = () => {}
  root.add(drops)
  const drop = new THREE.Object3D()
  function draw() {
    const t = elapsed - baseStart
    uniforms.time.value = elapsed
    uniforms.impact.value.set(t-bursts[0], t-bursts[2])
    let count = 0
    for (let j = 0; j < bursts.length; j++) {
      const age = t-bursts[j]
      if (age < 0 || age > 1.26) continue
      for (let i = 0; i < 72; i++) {
        const a = i*2.4 + j*1.2
        const v = 2.15 + 1.23*(1+Math.cos(a*3.6)) + (j%2)*.7
        const h = age*(v-4.9*age)
        if (h < 0) continue
        const r = .81 + .21*Math.cos(a*7) + age*(1.03+.36*Math.sin(a*4))
        const w = .013 + .021*(1+Math.cos(a*11))
        drop.position.set(r*Math.sin(a), h, r*Math.cos(a))
        drop.scale.set(w, w*(1+Math.abs(v-9.8*age)*.48), w)
        drop.updateMatrix()
        drops.setMatrixAt(count++, drop.matrix)
      }
    }
    drops.count = count
    drops.visible = count > 0
    if (count) drops.instanceMatrix.needsUpdate = true
  }
  return {clock, pause, restart, draw, ready, buffers}
}
