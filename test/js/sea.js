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
    resetRunoff()
    baseStart = replay ? 0 : rise
    elapsed = 0
  }

  // WaterCap and WaterCapRerlection are horizontal discs in the Unity postcard.
  // In local FBX units their heights are -0.335 and -0.323 relative to the rig.
  const uniforms = {
    seaTime: {value: 0}, seaImpact: {value: new THREE.Vector2(-5, -5)},
    seaTrail: {value: new THREE.Vector4()}, seaContact: {value: new THREE.Vector3()},
    seaLocal: {value: new THREE.Matrix4()}, seaEye: {value: new THREE.Vector3()},
    seaToView: {value: new THREE.Matrix4()},
  }
  const loader = new THREE.TextureLoader()
  const pending = []
  function map(key, file, repeat = false) {
    const slot = uniforms[key] = {value: null}
    pending.push(loader.loadAsync('assets/sea-' + file).then(texture => {
      if (repeat) texture.wrapS = texture.wrapT = THREE.RepeatWrapping
      texture.flipY = false
      slot.value = texture
    }))
  }
  map('seaSky', 'atlantic.jpg')
  map('seaTile', 'caustics.jpg')
  map('seaNoise', 'wave.jpg', true)
  map('seaEdge', 'edge.png')
  map('seaSpray', 'spray.png')
  function updateView(renderer, scene, camera) {
    const local = uniforms.seaLocal.value.copy(root.matrixWorld).invert()
    uniforms.seaEye.value.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(local)
    uniforms.seaToView.value.multiplyMatrices(camera.matrixWorldInverse, root.matrixWorld)
  }
  const ocean = `
    uniform float seaTime;
    uniform sampler2D seaTile, seaNoise, seaSky;
    uniform vec3 seaEye;
    uniform vec2 seaImpact;
    uniform vec4 seaTrail;
    uniform vec3 seaContact;
    const float waterLine = -0.33;
    vec3 atlantic(vec3 r) {
      vec2 st = vec2(atan(r.z,r.x)*0.15915494+.5, .5-asin(clamp(r.y,-1.,1.))*.31830989);
      vec3 sky = texture2D(seaSky, st).rgb;
      return sky*sky;
    }
    // Sample the 8 x 8 Unity caustics flipbook without crossing tile borders.
    float seaFrame(vec2 uv,float id) {
      vec2 tile = vec2(mod(id,8.), floor(mod(id,64.)*.125));
      return texture2D(seaTile, (tile + .012 + .976*fract(uv))*.125).r;
    }
    float caustics(vec2 uv) {
      float f = seaTime*50.;
      uv += vec2(-.026,.021)*seaTime;
      return mix(seaFrame(uv,floor(f)),seaFrame(uv,floor(f)+1.),fract(f));
    }
    float wake(float r, float age) {
      float x = r - .84 - age*1.09;
      return step(0., age)*(1.-smoothstep(.36,1.85,age))*exp(-3.2*abs(x))*(.66+.34*cos(21.*x));
    }
  `
  // Port the wet edge light and depth tint to the existing skinned PBR
  // materials. Keep the original skinning, AO, lights and normal maps.
  const edited = new Set()
  const splitStrands = []
  root.traverse(mesh => {
    if (!mesh.isMesh) return
    mesh.onBeforeRender = updateView
    const mat = mesh.material
    if (mesh.isSkinnedMesh && mat.name === 'Kelp') {
      // Finish the opaque model before blending any submerged strand edges.
      mesh.renderOrder = 1
      splitStrands.push(mesh)
    }
    if (edited.has(mat)) return
    edited.add(mat)
    const kelp = mat.name === 'Kelp', eye = mat.name === 'Eyes'
    const inner = mat.name === 'KelpInner'
    // Draw the opaque lining before the cutout strands so soft edges blend over kelp.
    if (inner) mesh.renderOrder = -1
    const skin = mat.name === 'SeaTroll_Body'
    if (mat.map) mat.map.anisotropy = 4
    const compile = mat.onBeforeCompile
    mat.customProgramCacheKey = () => 'sea-v26-' + mat.name + (mesh.isSkinnedMesh ? '-rig' : '')
    if (inner) mat.defines.SEA_LINING = 1
    if (skin) mat.defines.SEA_SKIN = 1
    if (mat.name === 'Enamel') mat.defines.SEA_TEETH = 1
    if (mat.name === 'Tongue') mat.defines.SEA_TONGUE = 1
    if (kelp) {
      // Keep the seabed and submerged strands in the opaque queue with depth writes.
      mat.blending = THREE.CustomBlending
      mat.blendSrc = THREE.SrcAlphaFactor
      mat.blendDst = THREE.OneMinusSrcAlphaFactor
      mat.blendSrcAlpha = THREE.OneFactor
      mat.blendDstAlpha = THREE.OneMinusSrcAlphaFactor
      if (mesh.isSkinnedMesh) mat.defines.SEA_STRANDS = 1
      mat.extensions = {...mat.extensions, derivatives: true}
    }
    if (eye) mat.defines.SEA_EYE = 1
    if (kelp) mat.defines.SEA_KELP = 1
    mat.onBeforeCompile = shader => {
      compile.call(mat, shader)
      Object.assign(shader.uniforms, uniforms)
      shader.vertexShader = `
        varying vec3 seaPoint;
        uniform mat4 seaLocal, seaToView;
        uniform vec2 seaImpact;
        uniform float seaTime;
      ` + shader.vertexShader.replace('#include <project_vertex>', `
        seaPoint = (seaLocal * modelMatrix * vec4(transformed,1.)).xyz;
        #ifdef SEA_STRANDS
          float loose = smoothstep(.16,.95,uv.y);
          float surge = max(0.,seaImpact.x);
          float flow = .012+.074*step(0.,seaImpact.x)*exp(-surge*.86);
          vec2 bend = sin(vec2(2.7,3.6)*seaTime + position.zx*3.2 - uv.y*2.1);
          seaPoint.xz += bend*loose*flow;
        #endif
        vec3 refracted = seaPoint;
        float under = max(0., -.33 - seaPoint.y);
        refracted.y += .23*under;
        refracted.xz += min(1.,under)*.021*sin(seaTime*1.7+seaPoint.zx*5.+seaPoint.y*4.);
        vec4 mvPosition = seaToView * vec4(refracted, 1.);
        gl_Position = projectionMatrix * mvPosition;
      `)
      shader.fragmentShader = ocean + `
        varying vec3 seaPoint;
        uniform mat4 seaLocal;
      ` + shader.fragmentShader.replace('#include <clipping_planes_fragment>', `
        #include <clipping_planes_fragment>
        #ifdef SEA_STRANDS
          // The waves rise up to .026 above their plane. Keep the narrow
          // intersection band in the depth-tested pass below the reflections.
          bool aboveSurface = seaPoint.y > waterLine + .034;
          #ifdef SEA_ABOVE
            if (!aboveSurface) discard;
          #else
            if (aboveSurface) discard;
          #endif
        #endif
        // Only show submerged fragments through the opening on the postcard.
        float margin = 0.;
        float sub = max(0.,waterLine-seaPoint.y);
        if (sub > .001) {
          float fraction = .77*sub / max(.0001,seaEye.y-waterLine+.77*sub);
          vec2 hit = mix(seaPoint.xz,seaEye.xz,clamp(fraction,0.,1.));
          margin = smoothstep(1.47,2.24,length(hit));
          if (margin >= 1. || seaEye.y < waterLine) discard;
        }
      `).replace('#include <alphatest_fragment>', `
        #ifdef SEA_KELP
          float width = clamp(fwidth(diffuseColor.a)*.63,.065,.27);
          float cov = smoothstep(.29-width,.29+width,diffuseColor.a);
          #ifdef SEA_ABOVE
            // Strengthen the centre of each textured ribbon. Leave the
            // transparent gaps and fine outer tips open.
            float core = smoothstep(.14,.43,diffuseColor.a);
            cov = mix(cov,1.,core*.83);
            if (cov < .16) discard;
          #else
            if (cov < .08) discard;
          #endif
          diffuseColor.a = cov;
        #elif defined(SEA_LINING)
          diffuseColor.rgb *= mix(vec3(.31,.32,.19),vec3(1.),diffuseColor.a);
          diffuseColor.a = 1.;
        #else
          #include <alphatest_fragment>
        #endif
      `).replace('#include <lights_physical_fragment>', `
        // Fresnel values from the body and kelp Shader Graphs.
        float edge = 1.-clamp(dot(normal,normalize(vViewPosition)),0.,1.);
        #ifdef SEA_SKIN
          diffuseColor.rgb = diffuseColor.rgb * vec3(.62,.71,.81) + vec3(.002,.004,.009);
          float film = clamp(1.-max(seaImpact.x,0.)*.09,.22,1.);
          roughnessFactor = clamp(roughnessFactor-.075*edge-.066*film,.27,.76);
        #elif defined(SEA_TEETH)
          roughnessFactor = clamp(roughnessFactor,.31,.61);
        #elif defined(SEA_TONGUE)
          roughnessFactor = clamp(roughnessFactor,.39,.62);
        #elif defined(SEA_KELP)
          roughnessFactor = clamp(roughnessFactor,.39,.79);
        #endif
        #include <lights_physical_fragment>
      `).replace('#include <tonemapping_fragment>', `
        vec3 lr = normalize(mat3(seaLocal)*inverseTransformDirection(reflect(-normalize(vViewPosition),normal),viewMatrix));
        vec3 sky = atlantic(lr);
        #ifdef SEA_KELP
          float rim = pow(.093*pow(edge,1.8),.907);
          gl_FragColor.rgb *= vec3(.93,1.,.97);
          #ifdef SEA_ABOVE
            gl_FragColor.rgb += vec3(.76,.79,.56)*(.13*rim) + sky*(.002+.026*rim);
          #else
            gl_FragColor.rgb += vec3(.58,.79,.68)*(.53*rim) + sky*(.016+.15*rim);
          #endif
        #elif defined(SEA_LINING)
          gl_FragColor.rgb *= vec3(.77,.82,.72);
        #elif defined(SEA_EYE)
          // The cornea reflects a broad sky and a small, sharper key light.
          float glint = pow(max(0.,dot(lr,normalize(vec3(-.31,.58,.82)))),56.);
          gl_FragColor.rgb = 1.14*gl_FragColor.rgb + sky*(.065+.32*edge*edge) + vec3(2.4)*glint;
        #elif defined(SEA_TEETH)
          gl_FragColor.rgb = gl_FragColor.rgb*vec3(.97,1.,1.08) + sky*(.029+.045*edge);
        #elif defined(SEA_TONGUE)
          gl_FragColor.rgb = gl_FragColor.rgb*.67 + sky*.017;
        #elif defined(SEA_SKIN)
          // Let normal-map specular highlights carry the wet skin above water.
          float skyWeight = mix(1.,.23,smoothstep(.0,.16,seaPoint.y-waterLine));
          float rim = pow(.012*pow(edge,3.22),.988);
          gl_FragColor.rgb += skyWeight * (vec3(.982,1.081,1.498)*rim + sky*(.037+.23*pow(edge,3.))*(1.-roughnessFactor));
        #else
          float rim = pow(.012*pow(edge,3.22),.988);
          gl_FragColor.rgb += vec3(.982,1.081,1.498)*rim + sky*(.037+.23*pow(edge,3.))*(1.-roughnessFactor);
        #endif
        // Compress the warm highlights, retaining the original skin creases.
        vec3 L = gl_FragColor.rgb;
        vec3 localN = normalize(mat3(seaLocal)*inverseTransformDirection(normal,viewMatrix));
        float backLight = max(0.,dot(localN,normalize(vec3(.61,.66,-.53))));
        float fill = smoothstep(-.48,.76,dot(localN,normalize(vec3(-.68,.72,.32))));
        L *= mix(vec3(.63,.75,.92),vec3(1.21,1.17,1.16),fill);
        #if defined(SEA_ABOVE)
          L += vec3(.028,.035,.023)*backLight*backLight*edge;
        #elif defined(SEA_SKIN)
          L += mix(vec3(.145,.26,.39),vec3(.052,.06,.064),smoothstep(.0,.16,seaPoint.y-waterLine))*backLight*backLight*edge;
        #elif !defined(SEA_TONGUE) && !defined(SEA_TEETH) && !defined(SEA_LINING)
          L += vec3(.145,.26,.39)*backLight*backLight*edge;
        #endif
        gl_FragColor.rgb = L / (vec3(1.) + .55*L);
        float line = abs(seaPoint.y-waterLine);
        if (sub > 0.) {
          float c = caustics(seaPoint.xz*.38 + seaPoint.y*vec2(.18,.24));
          vec3 light = exp(-sub*vec3(.91,.38,.24));
          gl_FragColor.rgb *= light*(.74+2.2*c);
          gl_FragColor.rgb += (1.-light)*vec3(.005,.15,.205) + c*vec3(.026,.135,.14);
          gl_FragColor.rgb = mix(gl_FragColor.rgb,vec3(.009,.12,.17),margin);
        }
        gl_FragColor.rgb += vec3(.38,.65,.72)*(1.-smoothstep(.002,.066,line));
        #include <tonemapping_fragment>
      `)
    }
  })

  // A second draw of the same animated buffers, with complementary clipping.
  // The body and lining already occlude the water via the depth buffer. Only
  // the soft edges need the water colour behind them before they blend.
  for (const source of splitStrands) {
    const above = source.material.clone()
    above.defines = {...source.material.defines, SEA_ABOVE: 1}
    above.onBeforeCompile = source.material.onBeforeCompile
    above.customProgramCacheKey = () => 'sea-v26-kelp-above'
    above.transparent = true
    above.depthTest = above.depthWrite = true
    const layer = new THREE.SkinnedMesh(source.geometry, above)
    layer.name = 'Sea_KelpAbove'
    layer.userData.skipTap = true
    layer.frustumCulled = source.frustumCulled
    layer.bindMode = source.bindMode
    layer.bind(source.skeleton, source.bindMatrix)
    layer.renderOrder = 3
    layer.onBeforeRender = updateView
    source.add(layer)
  }

  const surfaceVertex = `
    uniform float seaTime;
    varying vec3 p;
    void main() {
      p = position;
      p.y += .013*(sin(5.*p.z + seaTime*1.6 + sin(3.*p.x)) + .53*sin(8.*p.x-seaTime*2.1));
      gl_Position = projectionMatrix*modelViewMatrix*vec4(p,1.);
    }`
  const surfaceFragment = ocean + `
    varying vec3 p;
    uniform sampler2D seaEdge;
    void main() {
      vec2 q = p.xz;
      float r = length(q);
      float t = seaTime;
      vec3 a = texture2D(seaNoise,q*vec2(.25,.36)+vec2(.057,-.028)*t).rgb;
      vec3 b = texture2D(seaNoise,q.yx*vec2(.43,.33)+vec2(.015,.041)*t).grb;
      vec3 c = texture2D(seaNoise,q*vec2(.86,1.35)+vec2(-.052,.064)*t).rgb;
      float w = wake(r,seaImpact.x)+wake(r,seaImpact.y);
      float turbulence = (a.b + b.b - 1.)*.21;
      // A trail after each strong wave and contact foam following the rig.
      float age = seaImpact.y >= 0. ? seaImpact.y : seaImpact.x;
      float trail = step(.0,age)*exp(-.87*max(age,0.));
      float outer = length(q+vec2(0.,.17));
      float swell = sin(outer*16.-age*13.+turbulence*3.);
      float echoWave = trail*exp(-1.9*abs(outer-.16-.69*age))*(.5+.5*swell);
      w += .68*echoWave;
      float d = length(q-seaContact.xz)+.55*turbulence;
      float shadow = 1.-smoothstep(.28,1.65,d);
      float l = length(q - seaTrail.xy), h = length(q - seaTrail.zw);
      float drip = (1.-smoothstep(.0,.21,min(l,h)))*trail;
      float foam = (1.-smoothstep(.01,.31,abs(d-seaContact.y)))*(.45+.46*trail)+w+drip;
      foam += .58*trail*exp(-1.35*abs(d-.9))*(.54+.46*b.b);
      float cap = smoothstep(.39,.69,a.b*.24+b.b*.26+c.b*.5+.2*foam)*foam;
      vec3 col;
      float opacity;
      #ifdef CAUSTIC
        float light = caustics(q*.42 + .15*a.xy + .09*b.xy);
        vec3 base = mix(vec3(.002,.045,.084),vec3(.016,.24,.33),.42+turbulence*2.5);
        col = base*(1.-.7*shadow) + vec3(.095,.55,.68)*light;
        float feather = texture2D(seaEdge, .5 + q/6.43 + turbulence*.14).r;
        feather = smoothstep(.06,.88,feather);
        opacity = feather*clamp(.8+light*.65+shadow*.12,.0,1.);
      #else
        vec2 slope = (a.xy-.5)*.39+(b.xy-.5)*.32+(c.xy-.5)*.16;
        slope += w*.29*q/max(r,.01)*sin(20.*r-t*21.);
        vec3 n = normalize(vec3(slope.x,1.,slope.y));
        vec3 view = normalize(seaEye-p);
        vec3 reflected = reflect(-view,n);
        float fresnel = pow(1.-clamp(dot(n,view),0.,1.),3.);
        vec3 sky = atlantic(reflected);
        // Break up the reflected silhouette under the moving torso.
        vec2 footprint = (q-seaContact.xz) + slope*.84;
        float occlusion = 1.-smoothstep(.12,.92,length(footprint*vec2(1.2,.85)));
        sky *= 1.-.68*occlusion;
        float glint = pow(max(0.,dot(reflected,normalize(vec3(-.35,.78,-.54)))),92.);
        float edgeFoam = smoothstep(.79,.94,c.b+.17*a.b);
        col = mix(vec3(.012,.11,.15),sky,.84) + vec3(.89,.98,1.)*glint*1.4;
        col = mix(col,vec3(.77,.94,1.),clamp(cap*1.6+edgeFoam*.53,0.,1.));
        float feather = texture2D(seaEdge,.5 + q/4.94 + turbulence*.05).r;
        opacity = feather*clamp(.29+.52*fresnel+.7*glint+cap+.35*edgeFoam,0.,1.);
      #endif
      gl_FragColor = vec4(col,opacity);
      #include <encodings_fragment>
    }`
  function surface(name, radius, height, order) {
    const geo = new THREE.RingGeometry(.001, radius, 80, 26)
    geo.rotateX(-Math.PI/2)
    geo.translate(0, height, 0)
    const mat = new THREE.ShaderMaterial({
      uniforms, vertexShader: surfaceVertex, fragmentShader: surfaceFragment,
      defines: {[name]: 1}, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    })
    const mesh = new THREE.Mesh(geo,mat)
    mesh.name = 'Sea_' + name
    mesh.onBeforeRender = updateView
    mesh.renderOrder = order
    root.add(mesh)
  }
  surface('CAUSTIC',3.216,-.335,1)
  surface('REFLECTION',2.473,-.323,2)


  // Use the same regions of NamuFX's particle atlas as the two prefab
  // emitters. Each burst lives on the animation clock, even after a pause.
  const bursts = [.08175181,.08461026,.7883212,.7908061].map(f => f*duration)
  const sprayGeometry = new THREE.PlaneGeometry(1,1)
  const atlas = new THREE.InstancedBufferAttribute(new Float32Array(240*4),4)
  const fades = new THREE.InstancedBufferAttribute(new Float32Array(240),1)
  sprayGeometry.setAttribute('sprayUV',atlas)
  sprayGeometry.setAttribute('fade',fades)
  const sprayMaterial = new THREE.ShaderMaterial({
    uniforms, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    vertexShader: `
      attribute vec4 sprayUV;
      attribute float fade;
      varying vec2 coord;
      varying float strength;
      void main() {
        coord = sprayUV.xy + sprayUV.zw*mix(vec2(.018),vec2(.982),vec2(uv.x,1.-uv.y));
        strength = fade;
        vec4 centre = instanceMatrix[3];
        vec4 mv = modelViewMatrix*centre;
        float unitSize = length(modelViewMatrix[0].xyz);
        vec2 axis = instanceMatrix[0].xy;
        mv.xy += unitSize*(axis*position.x+instanceMatrix[1].xy*position.y);
        gl_Position = projectionMatrix*mv;
      }`,
    fragmentShader: `
      uniform sampler2D seaSpray;
      varying vec2 coord;
      varying float strength;
      void main() {
        float alpha = texture2D(seaSpray,coord).r*strength;
        gl_FragColor = vec4(.71,.94,1.,alpha);
        #include <encodings_fragment>
      }`,
  })
  const drops = new THREE.InstancedMesh(sprayGeometry,sprayMaterial,240)
  drops.frustumCulled = false
  drops.renderOrder = 4
  drops.name = 'Sea_Spray'
  drops.raycast = () => {}
  root.add(drops)
  const drop = new THREE.Object3D()
  // Track the actual animated bones. Once a droplet leaves the rig, its
  // origin is fixed in marker space so it cannot follow a swinging arm.
  const joints = ['Root_M','MiddleFinger3_L','MiddleFinger3_R'].map(name => {
    const bone = root.getObjectByName('Sea_Troll_Rig_01' + name)
    return {bone, local: new THREE.Vector3()}
  })
  const inverse = new THREE.Matrix4()
  function contact() {
    root.updateWorldMatrix(true, false)
    inverse.copy(root.matrixWorld).invert()
    for (const {bone, local} of joints) {
      bone.updateWorldMatrix(true, false)
      local.setFromMatrixPosition(bone.matrixWorld).applyMatrix4(inverse)
    }
    const [{local: hip}, {local: left}, {local: right}] = joints
    uniforms.seaTrail.value.set(left.x,left.z,right.x,right.z)
    const up = THREE.MathUtils.smoothstep(hip.y,-1.3,.95)
    uniforms.seaContact.value.set(hip.x*.73,.68+.14*up,hip.z*.6+.17)
  }

  // One instanced draw for free-falling beads, narrow tails and their impacts.
  // Matrix columns hold the tail vector, diameter, fade, ring age and centre.
  const capacity = 192
  const runoffMaterial = new THREE.ShaderMaterial({
    uniforms, transparent: true, depthTest: true, depthWrite: false, side: THREE.DoubleSide,
    vertexShader: `
      uniform float seaTime;
      varying vec2 coord;
      varying vec3 params;
      void main() {
        vec3 centre = instanceMatrix[3].xyz;
        vec3 tail = instanceMatrix[0].xyz;
        float size = instanceMatrix[1].x;
        float ring = instanceMatrix[1].z;
        vec4 mv = modelViewMatrix * vec4(centre,1.);
        float stretch = 0.;
        coord = position.xy * 2.;
        if (ring >= 0.) {
          vec3 p = centre + vec3(position.x,0.,position.y)*size;
          // Match the two waves of the reflection plane.
          p.y += .013*(sin(5.*p.z + seaTime*1.6 + sin(3.*p.x)) + .53*sin(8.*p.x-seaTime*2.1));
          mv = modelViewMatrix * vec4(p,1.);
        } else {
          // Orient the streak along the projected trajectory. A drop coming
          // toward the lens becomes a bead instead of a vertical screen line.
          vec3 delta = mat3(modelViewMatrix)*tail;
          vec2 d = delta.xy - mv.xy*(delta.z/min(mv.z,-.0001));
          float len = length(d);
          vec2 axis = len > .000001 ? d/len : vec2(0.,1.);
          vec2 side = vec2(axis.y,-axis.x);
          float width = length(modelViewMatrix[0].xyz)*size;
          stretch = min(len/max(width,.000001),12.);
          mv.xyz += delta*(.5+position.y);
          mv.xy += width*(side*position.x + axis*position.y);
        }
        params = vec3(instanceMatrix[1].y,ring,stretch);
        gl_Position = projectionMatrix*mv;
      }`,
    fragmentShader: `
      varying vec2 coord;
      varying vec3 params;
      void main() {
        float alpha = params.x;
        vec3 col;
        if (params.y >= 0.) {
          float r = length(coord);
          float arc = 1. - smoothstep(.025,.14,abs(r-.83));
          float wake = 1. - smoothstep(.04,.13,abs(r-.53));
          float light = .72 + .28*sin(10.*coord.x + 6.*coord.y + params.y*3.);
          alpha *= (arc + .42*wake)*light;
          col = vec3(.43,.85,1.);
        } else {
          float s = params.z;
          vec2 p = vec2(coord.x,coord.y*(1.+s)+s);
          float along = clamp(p.y/max(.001,2.*s),0.,1.);
          float taper = min(s,1.)*along;
          float r = length(vec2(p.x/(1.-.79*taper),p.y-clamp(p.y,0.,2.*s)));
          float rim = smoothstep(.33,.84,r);
          float glint = max(0.,1.-length((p-vec2(-.24,-.33))*vec2(1.5,1.9)));
          float stripe = max(0.,1.-abs(p.x+.17)*4.);
          col = mix(vec3(.08,.34,.49),vec3(.66,.92,1.),rim);
          col += vec3(.84,.96,1.)*(glint*glint + .67*stripe);
          alpha *= (1.-smoothstep(.62,1.,r))*(1.-.8*taper);
        }
        gl_FragColor = vec4(col,alpha);
        #include <encodings_fragment>
      }`,
  })
  const rain = new THREE.InstancedMesh(new THREE.PlaneGeometry(1,1),runoffMaterial,capacity)
  rain.name = 'Sea_Runoff'
  rain.frustumCulled = false
  rain.userData.skipTap = true
  rain.raycast = () => {}
  rain.renderOrder = 5
  rain.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
  rain.count = 0
  rain.visible = false
  root.add(rain)

  // Rest-space landmarks on the v24 GLB. Sample only these vertices, after
  // skinning. The two sides of the troll do not share a particle origin.
  const emitters = []
  function sourcesOn(mesh, points) {
    const pos = mesh.geometry.attributes.position
    const test = new THREE.Vector3()
    for (const [x,y,z] of points) for (const sign of [-1,1]) {
      const target = new THREE.Vector3(x*sign,y,z)
      let closest = Infinity, vertex = 0
      for (let j=0; j<pos.count; j++) {
        const d = test.fromBufferAttribute(pos,j).distanceToSquared(target)
        if (d < closest) { closest = d; vertex = j }
      }
      emitters.push({mesh,vertex,sign,point:new THREE.Vector3(),prev:new THREE.Vector3(),
        speed:new THREE.Vector3(),next:0,cycle:0})
    }
  }
  sourcesOn(root.getObjectByName('Body'), [
    [.15,3.94,.75],[.47,4.17,.62], // chin and jaw
    [1.63,2.26,.12],[1.65,2.39,-.105],[1.58,2.3,.24],[1.39,3.07,-.2], // hands and arms
  ])
  sourcesOn(splitStrands[0], [
    [.35,4.81,.19],[.64,4.38,-.19],[.83,4.10,.16],[.96,3.67,-.24], // crown and shoulders
    [.77,2.6,-.38],[.54,2.35,.57],[.2,2.2,.76],[.83,1.6,.28], // outer kelp
  ])
  const particles = Array.from({length:capacity},()=>({
    born:-10, end:-10, p:new THREE.Vector3(), v:new THREE.Vector3(),
  }))
  let cursor=0, previous=-1
  const randomAt = seed => {
    const n = Math.sin(seed*74.37+13.257)*43758.5453
    return n-Math.floor(n)
  }
  function resetRunoff() {
    previous=-1
    cursor=0
    rain.visible=false
    rain.count=0
    for (const p of particles) p.end=-10
    emitters.forEach((source,i)=>{
      source.next=.18+.61*randomAt(i+31)
      source.cycle=0
      source.bead=0
      source.speed.setScalar(0)
    })
  }
  resetRunoff()

  const gravity = 14.8, surfaceY = -.315
  const velocity = new THREE.Vector3()
  function emit(source,i,now,wet,dt) {
    const born=source.next
    // Sample the moving mesh at each release, including subsequent beads
    // in a pour. A fast arm swing can move the hand between two drops.
    const j=source.bead
    if (j===0) {
      const seed=i*487+source.cycle++*11
      source.seed=seed
      source.nextPour=born+(.55+.46*randomAt(seed+1))*(1.+1.45*(1.-wet))
      source.amount=1+Math.floor(wet*(1.3+randomAt(seed+5)*2.3))
    }
    const seed=source.seed
    if (source.point.y<surfaceY+.07 || (j===0 && randomAt(seed+2)>wet*1.25)) {
      source.next=source.nextPour
      source.bead=0
      return
    }
    source.bead=(j+1)%source.amount
    source.next=source.bead ? born+.061 : source.nextPour
    const hip=joints[0].local
    const angle=Math.atan2(source.point.x-hip.x,source.point.z-hip.z)+.45*(randomAt(seed+3)-.5)
    const side=Math.sin(angle),front=Math.cos(angle)
    const drift=(.42+randomAt(seed+4)*.91)*(.4+.6*wet)
    // Retain part of the release velocity in marker space.
    const p=particles[cursor]
    cursor=(cursor+1)%capacity
    p.born=born
    p.p.copy(source.point).addScaledVector(source.speed,-Math.min(dt,Math.max(0,now-born)))
    p.p.x+=side*.039
    p.p.z+=front*.039
    p.v.set(side*drift, -.53-.38*randomAt(seed+6+j), front*drift)
    p.v.addScaledVector(source.speed,.26)
    p.v.x+=.21*(randomAt(seed+14+j)-.5)
    p.v.z+=.21*(randomAt(seed+21+j)-.5)
    p.v.y=Math.min(-.22,p.v.y)
    p.width=(.040+.023*randomAt(seed+7))*(1.-.16*j)*(.7+.3*wet)
    p.tail=j===0 ? .077*wet+.019 : .013+.025*randomAt(seed+j)
    p.strength=(.45+.49*wet)*(1.-.11*j)
    p.flight=(p.v.y+Math.sqrt(p.v.y*p.v.y+2*gravity*Math.max(.001,p.p.y-surfaceY)))/gravity
    p.ring=j===0 && Math.hypot(p.p.x+p.v.x*p.flight,p.p.z+p.v.z*p.flight)<2.24
    p.end=p.born+p.flight+(p.ring ? .44 : 0)
  }
  function drain(now) {
    if (now<0 || now>10.) { rain.visible=false;rain.count=0;return }
    const dt=now-previous
    const wet=1.-THREE.MathUtils.smoothstep(now,.94,9.)
    if (wet>0.) {
      root.updateMatrixWorld(true)
      for (let i=0;i<emitters.length;i++) {
        const source=emitters[i]
        const {mesh,point,prev,speed}=source
        prev.copy(point)
        mesh.boneTransform(source.vertex,point)
        point.applyMatrix4(mesh.matrixWorld).applyMatrix4(inverse)
        if (previous>=0 && dt>.00001 && dt<.2) {
          velocity.subVectors(point,prev).multiplyScalar(1/dt).clampLength(0,3.2)
          speed.lerp(velocity,1-Math.exp(-dt*17))
        } else speed.setScalar(0)
        if (source.next<now-.2) {
          source.bead=0
          source.next=now+.5*randomAt(i+source.cycle)
        }
        while (now>=source.next) emit(source,i,now,wet,dt)
      }
    }
    previous=now
    const buf=rain.instanceMatrix.array
    let count=0
    for (const p of particles) {
      if (now<p.born || now>=p.end) continue
      const t=Math.min(now-p.born,p.flight)
      const k=count++*16
      const ring=(now-p.born-p.flight)/.44
      const lag=ring>=0 ? 0 : Math.min(t,p.tail/(1+3.4*t))
      buf[k]=-p.v.x*lag
      buf[k+1]=lag*(gravity*(t-.5*lag)-p.v.y)
      buf[k+2]=-p.v.z*lag
      buf[k+4]=ring>=0 ? .072+.51*ring : p.width
      buf[k+5]=p.strength*(ring>=0 ? .76*(1-ring)*(1-ring) : Math.min(1,t*22))
      buf[k+6]=ring>=0 ? ring : -1
      buf[k+12]=p.p.x+p.v.x*t
      buf[k+13]=ring>=0 ? surfaceY : p.p.y+t*(p.v.y-.5*gravity*t)
      buf[k+14]=p.p.z+p.v.z*t
      buf[k+15]=1
    }
    rain.count=count
    rain.visible=count>0
    if (count) rain.instanceMatrix.needsUpdate=true
  }

  function draw() {
    const t = elapsed - baseStart
    uniforms.seaTime.value = elapsed
    uniforms.seaImpact.value.set(t-bursts[0], t-bursts[2])
    let count = 0
    for (let j = 0; j < bursts.length; j++) {
      const age = t-bursts[j]
      if (age < 0 || age > 1.32) continue
      const down = j >= 2
      for (let i = 0; i < 108; i++) {
        const a = i*2.4 + j*1.2
        const life = age - .055*(1+Math.sin(a*12.))
        if (life <= 0) continue
        const sheet = i < 18, mist = i >= 18 && i < 38
        const v = (down ? 1.12 : .91)*(2.9+1.1*(1+Math.cos(a*3.6))+(j%2)*.56)
        const progress = life/(sheet ? .56 : mist ? .72 : 2*v/9.8)
        if (progress >= 1) continue
        const h = sheet ? .27*Math.sin(progress*Math.PI) : mist ? life*.73 : life*(v-4.9*life)
        const r = .64+.19*Math.cos(a*7)+life*(1.2+.39*Math.sin(a*4))
        const w = sheet ? .5+.53*progress : mist ? .24+.8*progress : .027+.037*(1+Math.cos(a*11))
        const stretch = sheet ? 1.34 : mist ? 1 : 1+Math.abs(v-9.8*life)*.41
        drop.position.set(r*Math.sin(a), -.32+h, r*Math.cos(a)-.17)
        drop.scale.set(w,w*stretch,1)
        drop.rotation.z = sheet ? a-1.57 : mist ? a : -.33*Math.sin(a)*Math.sign(v-9.8*life)
        drop.updateMatrix()
        drops.setMatrixAt(count,drop.matrix)
        if (sheet) atlas.setXYZW(count,(i%2)*.25,.5,.25,.125)
        else if (mist) atlas.setXYZW(count,.625,.75,.125,.125)
        else atlas.setXYZW(count,.875,.875,.125,.125)
        fades.setX(count,(sheet ? .72 : mist ? .25 : .97)*Math.min(1,life*12)*(1-progress*progress))
        count++
      }
    }
    contact()
    drain(t-bursts[0])
    drops.count = count
    drops.visible = count > 0
    if (count) drops.instanceMatrix.needsUpdate = atlas.needsUpdate = fades.needsUpdate = true
  }
  return {clock, pause, restart, draw, ready: Promise.all([ready,...pending]), buffers}
}
