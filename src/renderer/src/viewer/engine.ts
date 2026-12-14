// The Viewer's 3D view: one WebGL renderer with orbit and fly cameras,
// environment lighting, helpers (grid, axes, wireframe, normals, bounds),
// animation playback, node selection, and comparing with the committed
// version side by side or by toggling. It only draws when something changed.

import {
  ACESFilmicToneMapping,
  AgXToneMapping,
  AnimationAction,
  AnimationClip,
  AnimationMixer,
  AxesHelper,
  BackSide,
  Box3,
  Box3Helper,
  BoxHelper,
  Clock,
  Color,
  DirectionalLight,
  EquirectangularReflectionMapping,
  GridHelper,
  Group,
  HemisphereLight,
  LinearToneMapping,
  LoopRepeat,
  Mesh,
  NeutralToneMapping,
  NoToneMapping,
  Object3D,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  SRGBColorSpace,
  Texture,
  Vector2,
  Vector3,
  WebGLRenderer,
  type Material,
  type ToneMapping
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { ColorEnvironment } from 'three/examples/jsm/environments/ColorEnvironment.js'
import { VertexNormalsHelper } from 'three/examples/jsm/helpers/VertexNormalsHelper.js'
import { materialsOf, measure } from './stats'
import { canvasShown } from './canvasShown'

export type EnvPreset = 'studio' | 'neutral' | 'sky' | 'sunset' | 'night' | 'none'
export type ToneName = 'aces' | 'agx' | 'neutral' | 'linear' | 'none'
export type CompareMode = 'off' | 'side' | 'toggle'

export const ENV_PRESETS: { id: EnvPreset; label: string }[] = [
  { id: 'studio', label: 'Studio' },
  { id: 'neutral', label: 'Neutral' },
  { id: 'sky', label: 'Daylight sky' },
  { id: 'sunset', label: 'Sunset' },
  { id: 'night', label: 'Night' },
  { id: 'none', label: 'Lights only' }
]

const TONES: Record<ToneName, ToneMapping> = {
  aces: ACESFilmicToneMapping,
  agx: AgXToneMapping,
  neutral: NeutralToneMapping,
  linear: LinearToneMapping,
  none: NoToneMapping
}

const BACKGROUND = new Color('#1b1b1b')
const MAX_NORMAL_VERTICES = 400_000
const IDLE_FRAMES = 60 // about a second with nothing to draw, then the frame loop sleeps

// A sky made of three colours and a sun, rendered into the environment map.
function skyScene(top: string, horizon: string, ground: string, sun: Vector3, sunColor: string, sunStrength: number): Scene {
  const scene = new Scene()
  const material = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      top: { value: new Color(top) },
      horizon: { value: new Color(horizon) },
      ground: { value: new Color(ground) },
      sun: { value: sun.clone().normalize() },
      sunColor: { value: new Color(sunColor) },
      sunStrength: { value: sunStrength }
    },
    vertexShader: 'varying vec3 vDir; void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `
      uniform vec3 top; uniform vec3 horizon; uniform vec3 ground; uniform vec3 sun; uniform vec3 sunColor; uniform float sunStrength;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 sky = h > 0.0 ? mix(horizon, top, pow(h, 0.6)) : mix(horizon, ground, pow(-h, 0.4));
        float s = max(dot(d, sun), 0.0);
        sky += sunColor * (pow(s, 900.0) * sunStrength + pow(s, 12.0) * 0.25);
        gl_FragColor = vec4(sky, 1.0);
      }`
  })
  scene.add(new Mesh(new SphereGeometry(1, 48, 24), material))
  return scene
}

export interface EngineState {
  grid: boolean
  axes: boolean
  wireframe: boolean
  normals: boolean
  bounds: boolean
  background: boolean
  blur: number
  lights: boolean
  exposure: number
  tone: ToneName
  fly: boolean
}

export class ViewerEngine {
  readonly renderer: WebGLRenderer
  readonly scene = new Scene()
  readonly camera = new PerspectiveCamera(45, 1, 0.01, 1000)
  readonly controls: OrbitControls
  object: Object3D | null = null
  compareObject: Object3D | null = null
  compareMode: CompareMode = 'off'
  showCompare = false // toggle mode: showing the committed version
  bounds = new Box3()
  state: EngineState = {
    grid: true,
    axes: false,
    wireframe: false,
    normals: false,
    bounds: false,
    background: false,
    blur: 0,
    lights: true,
    exposure: 1,
    tone: 'aces',
    fly: false
  }
  onFrame: (() => void) | null = null // called after each animated frame (scrubber)
  normalsSkipped = false

  private content = new Group()
  private compareContent = new Group()
  private helpers = new Group()
  private grid: GridHelper | null = null
  private axes: AxesHelper | null = null
  private boundsHelper: Box3Helper | null = null
  private normalHelpers: VertexNormalsHelper[] = []
  private selection: BoxHelper | null = null
  private selected: Object3D | null = null
  private hemi = new HemisphereLight(0xffffff, 0x444444, 1.2)
  private key = new DirectionalLight(0xffffff, 2)
  private pmrem: PMREMGenerator
  private envs = new Map<string, Texture>()
  private envBackground: Texture | null = null
  private ownedEnv: Texture[] = [] // project HDRIs we loaded (disposed with the engine)
  private mixer: AnimationMixer | null = null
  private action: AnimationAction | null = null
  private clips: AnimationClip[] = []
  private clock = new Clock()
  private frameId = 0
  private running = false // the frame loop is going (it sleeps when idle)
  private idleFrames = 0
  private dirty = true
  private disposed = false
  private wireframed = new Map<Material, boolean>()
  // Fly mode
  private keys = new Set<string>()
  private yaw = 0
  private pitch = 0
  private flySpeed = 5
  private dragging: { x: number; y: number } | null = null
  private canvas: HTMLCanvasElement

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    this.renderer = new WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.outputColorSpace = SRGBColorSpace
    this.renderer.toneMapping = TONES[this.state.tone]
    this.pmrem = new PMREMGenerator(this.renderer)
    this.scene.background = BACKGROUND
    this.scene.add(this.content, this.compareContent, this.helpers, this.hemi, this.key, this.key.target)
    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.12
    this.controls.screenSpacePanning = true
    this.controls.addEventListener('change', () => this.invalidate())
    this.camera.position.set(3, 2, 4)
    canvas.addEventListener('keydown', this.onKeyDown)
    canvas.addEventListener('keyup', this.onKeyUp)
    canvas.addEventListener('blur', this.onBlur)
    canvas.addEventListener('pointerdown', this.onPointerDown)
    canvas.addEventListener('pointermove', this.onPointerMove)
    canvas.addEventListener('pointerup', this.onPointerUp)
    canvas.addEventListener('wheel', this.onWheel, { passive: true })
    this.setEnvironment('studio')
    // The first frame now (one loop only, even if a change above already woke it).
    cancelAnimationFrame(this.frameId)
    this.running = true
    this.loop()
  }

  invalidate(): void {
    this.dirty = true
    this.wake()
  }

  // The frame loop stops after a second with nothing to draw (a still model,
  // or the tab hidden) and starts again on any change: every change, input,
  // animation and resize comes through invalidate(), and the orbit controls
  // report their moves through it too.
  private wake(): void {
    if (this.running || this.disposed) return
    this.running = true
    this.idleFrames = 0
    this.clock.getDelta() // the time asleep isn't a frame
    this.frameId = requestAnimationFrame(this.loop)
  }

  resize(width: number, height: number): void {
    if (width < 1 || height < 1) return
    this.renderer.setSize(width, height, false)
    this.invalidate()
  }

  // ---- Content ----

  setObject(object: Object3D | null, clips: AnimationClip[] = []): void {
    this.clearSelection()
    this.stopAnimation()
    this.content.clear()
    this.wireframed.clear()
    this.object = object
    this.clips = clips
    if (object) {
      this.content.add(object)
      this.mixer = clips.length ? new AnimationMixer(object) : null
    }
    this.measure()
    this.rebuildHelpers()
    // Keep wireframe and normals on for the next model if they were on.
    if (this.state.wireframe) this.applyWireframe(true)
    if (this.state.normals) this.applyNormals(true)
    this.frame()
  }

  setCompare(object: Object3D | null): void {
    this.compareContent.clear()
    this.compareObject = object
    if (object) this.compareContent.add(object)
    if (this.state.wireframe) this.applyWireframe(true)
    this.invalidate()
  }

  setCompareMode(mode: CompareMode): void {
    this.compareMode = mode
    this.showCompare = false
    this.invalidate()
  }

  toggleCompareSide(): void {
    this.showCompare = !this.showCompare
    this.invalidate()
  }

  private measure(): void {
    this.bounds = this.object ? measure(this.object) : new Box3()
    if (this.bounds.isEmpty()) this.bounds.set(new Vector3(-1, -1, -1), new Vector3(1, 1, 1))
  }

  private radius(): number {
    return Math.max(this.bounds.getSize(new Vector3()).length() / 2, 0.001)
  }

  // Fit the camera to the whole model (or one node). A new model gets the
  // usual three-quarter view; framing again keeps the direction you're looking from.
  frame(target?: Object3D, keepDirection = false): void {
    const box = target ? measure(target) : this.bounds
    if (box.isEmpty()) return
    const center = box.getCenter(new Vector3())
    const radius = Math.max(box.getSize(new Vector3()).length() / 2, 0.001)
    const dir = this.camera.position.clone().sub(this.controls.target)
    if (dir.lengthSq() < 1e-9 || (!target && !keepDirection)) dir.set(1, 0.65, 1.25)
    dir.normalize()
    const distance = radius / Math.sin(((this.camera.fov / 2) * Math.PI) / 180) * 1.05
    this.camera.position.copy(center).addScaledVector(dir, distance)
    const whole = this.radius()
    this.camera.near = Math.max(Math.min(radius, whole) / 1000, 0.0005)
    this.camera.far = Math.max(distance, whole) * 40
    this.camera.updateProjectionMatrix()
    this.controls.target.copy(center)
    this.controls.update()
    this.flySpeed = Math.max(whole / 4, 0.5)
    this.syncFlyAngles()
    this.invalidate()
  }

  // ---- Helpers ----

  private rebuildHelpers(): void {
    for (const h of this.helpers.children) (h as unknown as { dispose?: () => void }).dispose?.()
    this.helpers.clear()
    this.normalHelpers = []
    const size = this.bounds.getSize(new Vector3())
    const center = this.bounds.getCenter(new Vector3())
    const span = Math.max(size.x, size.z, 0.01)
    // A grid in round metres: 10 cells of 1, 10, 100... m, under the model.
    const cell = Math.pow(10, Math.floor(Math.log10(span)))
    const extent = Math.ceil((span * 1.6) / cell) * cell
    this.grid = new GridHelper(extent, Math.round(extent / cell) * 2, 0x555555, 0x333333)
    this.grid.position.set(center.x, this.bounds.min.y, center.z)
    this.axes = new AxesHelper(Math.max(size.length() * 0.35, 0.05))
    this.boundsHelper = new Box3Helper(this.bounds.clone(), new Color('#d9b45a'))
    this.helpers.add(this.grid, this.axes, this.boundsHelper)
    // Key light from the upper front right, scaled to the model.
    const r = this.radius()
    this.key.position.copy(center).add(new Vector3(r * 2, r * 3, r * 2.5))
    this.key.target.position.copy(center)
    this.applyHelpers()
  }

  private applyHelpers(): void {
    if (this.grid) this.grid.visible = this.state.grid
    if (this.axes) this.axes.visible = this.state.axes
    if (this.boundsHelper) this.boundsHelper.visible = this.state.bounds
    this.hemi.visible = this.state.lights
    this.key.visible = this.state.lights
    this.invalidate()
  }

  set(changes: Partial<EngineState>): void {
    const before = this.state
    this.state = { ...this.state, ...changes }
    if (changes.wireframe !== undefined && changes.wireframe !== before.wireframe) this.applyWireframe(changes.wireframe)
    if (changes.normals !== undefined && changes.normals !== before.normals) this.applyNormals(changes.normals)
    if (changes.tone) this.renderer.toneMapping = TONES[changes.tone]
    if (changes.exposure !== undefined) this.renderer.toneMappingExposure = changes.exposure
    if (changes.fly !== undefined && changes.fly !== before.fly) this.setFly(changes.fly)
    if (changes.background !== undefined || changes.blur !== undefined) this.applyBackground()
    this.applyHelpers()
  }

  private applyWireframe(on: boolean): void {
    for (const root of [this.object, this.compareObject]) {
      root?.traverse((o) => {
        for (const m of materialsOf(o)) {
          const mat = m as Material & { wireframe?: boolean }
          if (mat.wireframe === undefined) continue
          if (on) {
            if (!this.wireframed.has(m)) this.wireframed.set(m, mat.wireframe)
            mat.wireframe = true
          } else if (this.wireframed.has(m)) {
            mat.wireframe = this.wireframed.get(m)!
          }
        }
      })
    }
    if (!on) this.wireframed.clear()
    this.invalidate()
  }

  private applyNormals(on: boolean): void {
    for (const h of this.normalHelpers) {
      h.removeFromParent()
      h.dispose()
    }
    this.normalHelpers = []
    this.normalsSkipped = false
    if (on && this.object) {
      let budget = MAX_NORMAL_VERTICES
      const length = this.radius() * 0.02
      this.object.traverse((o) => {
        const mesh = o as Mesh
        const count = mesh.isMesh ? mesh.geometry.getAttribute('position')?.count ?? 0 : 0
        if (!count || !mesh.geometry.getAttribute('normal')) return
        if (count > budget) {
          this.normalsSkipped = true
          return
        }
        budget -= count
        const helper = new VertexNormalsHelper(mesh, length, 0x5fb3ff)
        this.normalHelpers.push(helper)
        this.helpers.add(helper)
      })
    }
    this.invalidate()
  }

  // ---- Environment ----

  async setEnvironment(preset: EnvPreset | `hdr:${string}`, loadHdr?: () => Promise<Texture>): Promise<void> {
    let env: Texture | null = null
    let background: Texture | null = null
    if (preset.startsWith('hdr:')) {
      const cached = this.envs.get(preset)
      if (cached) {
        env = cached
        background = (cached.userData.background as Texture) ?? cached
      } else if (loadHdr) {
        const equirect = await loadHdr()
        if (this.disposed) return
        equirect.mapping = EquirectangularReflectionMapping
        env = this.pmrem.fromEquirectangular(equirect).texture
        env.userData.background = equirect
        background = equirect
        this.envs.set(preset, env)
        this.ownedEnv.push(env, equirect)
      }
    } else if (preset !== 'none') {
      env = this.envs.get(preset) ?? null
      if (!env) {
        const scene =
          preset === 'studio'
            ? new RoomEnvironment()
            : preset === 'neutral'
              ? new ColorEnvironment(0x9a9a9a)
              : preset === 'sky'
                ? skyScene('#3d7ad6', '#cfe3f5', '#5a5246', new Vector3(0.5, 0.75, 0.35), '#fff4dc', 40)
                : preset === 'sunset'
                  ? skyScene('#27315c', '#ff9b5c', '#3a2a24', new Vector3(-0.8, 0.12, 0.4), '#ffb36b', 30)
                  : skyScene('#05070f', '#1b2440', '#0b0b0f', new Vector3(0.3, 0.6, -0.5), '#c8d6ff', 6)
        env = this.pmrem.fromScene(scene, preset === 'studio' ? 0.04 : 0).texture
        scene.traverse((o) => {
          const mesh = o as Mesh
          mesh.geometry?.dispose()
          for (const m of materialsOf(o)) m.dispose()
        })
        this.envs.set(preset, env)
      }
      background = env
    }
    this.scene.environment = env
    this.envBackground = background
    this.applyBackground()
  }

  private applyBackground(): void {
    const show = this.state.background && this.envBackground
    this.scene.background = show ? this.envBackground : BACKGROUND
    this.scene.backgroundBlurriness = show ? this.state.blur : 0
    this.invalidate()
  }

  // ---- Animation ----

  get animations(): AnimationClip[] {
    return this.clips
  }

  playClip(index: number): void {
    if (!this.mixer || !this.clips[index]) return
    this.action?.stop()
    this.action = this.mixer.clipAction(this.clips[index])
    this.action.setLoop(LoopRepeat, Infinity)
    this.action.reset().play()
    this.action.paused = false
    this.clock.getDelta()
    this.invalidate()
  }

  setPaused(paused: boolean): void {
    if (this.action) this.action.paused = paused
    this.clock.getDelta()
    this.invalidate()
  }

  setSpeed(speed: number): void {
    if (this.mixer) this.mixer.timeScale = speed
  }

  get time(): number {
    return this.action?.time ?? 0
  }

  get playing(): boolean {
    return !!this.action && !this.action.paused && this.action.isRunning()
  }

  seek(time: number): void {
    if (!this.action || !this.mixer) return
    this.action.time = time
    this.mixer.update(0)
    this.invalidate()
  }

  stopAnimation(): void {
    this.action?.stop()
    this.action = null
    this.mixer?.stopAllAction()
    if (this.object && this.mixer) this.mixer.uncacheRoot(this.object)
    this.mixer = null
  }

  // ---- Scene graph ----

  select(node: Object3D | null): void {
    this.clearSelection()
    this.selected = node
    if (node) {
      this.selection = new BoxHelper(node, 0xffaa33)
      this.scene.add(this.selection)
    }
    this.invalidate()
  }

  private clearSelection(): void {
    if (this.selection) {
      this.selection.removeFromParent()
      this.selection.dispose()
    }
    this.selection = null
    this.selected = null
  }

  // ---- Fly mode (WASD) ----

  private setFly(on: boolean): void {
    this.controls.enabled = !on
    this.keys.clear()
    if (on) {
      this.syncFlyAngles()
      this.canvas.focus()
    } else {
      // Orbit around a point in front of where you ended up.
      const forward = new Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion)
      this.controls.target.copy(this.camera.position).addScaledVector(forward, Math.max(this.radius() * 0.5, 0.5))
      this.controls.update()
    }
    this.invalidate()
  }

  private syncFlyAngles(): void {
    const forward = new Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion)
    this.yaw = Math.atan2(-forward.x, -forward.z)
    this.pitch = Math.asin(Math.max(-1, Math.min(1, forward.y)))
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (!this.state.fly) return
    if (e.key === 'Escape') {
      this.set({ fly: false })
      this.onFlyExit?.()
      e.stopPropagation()
      return
    }
    const k = e.key.toLowerCase()
    if (['w', 'a', 's', 'd', 'q', 'e', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'shift', ' '].includes(k)) {
      this.keys.add(k)
      e.preventDefault()
      e.stopPropagation() // not a review shortcut while flying
      this.clock.getDelta()
      this.invalidate()
    }
  }

  onFlyExit: (() => void) | null = null

  private onKeyUp = (e: KeyboardEvent) => {
    this.keys.delete(e.key.toLowerCase())
  }

  private onBlur = () => this.keys.clear()

  private onPointerDown = (e: PointerEvent) => {
    if (!this.state.fly) return
    this.canvas.focus()
    this.dragging = { x: e.clientX, y: e.clientY }
    this.canvas.setPointerCapture(e.pointerId)
  }

  private onPointerMove = (e: PointerEvent) => {
    if (!this.state.fly || !this.dragging) return
    this.yaw -= (e.clientX - this.dragging.x) * 0.004
    this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch - (e.clientY - this.dragging.y) * 0.004))
    this.dragging = { x: e.clientX, y: e.clientY }
    this.invalidate()
  }

  private onPointerUp = (e: PointerEvent) => {
    this.dragging = null
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId)
  }

  private onWheel = (e: WheelEvent) => {
    if (!this.state.fly) return
    this.flySpeed = Math.max(0.05, this.flySpeed * (e.deltaY > 0 ? 0.85 : 1.18))
  }

  get speed(): number {
    return this.flySpeed
  }

  private updateFly(dt: number): boolean {
    this.camera.quaternion.setFromEuler(this.camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ'))
    if (!this.keys.size) return false
    const k = this.keys
    const forward = new Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion)
    const right = new Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion)
    const move = new Vector3()
    if (k.has('w') || k.has('arrowup')) move.add(forward)
    if (k.has('s') || k.has('arrowdown')) move.sub(forward)
    if (k.has('d') || k.has('arrowright')) move.add(right)
    if (k.has('a') || k.has('arrowleft')) move.sub(right)
    if (k.has('e') || k.has(' ')) move.y += 1
    if (k.has('q')) move.y -= 1
    if (move.lengthSq() === 0) return false
    move.normalize().multiplyScalar(this.flySpeed * (k.has('shift') ? 4 : 1) * dt)
    this.camera.position.add(move)
    return true
  }

  // ---- Drawing ----

  private loop = () => {
    if (this.disposed) {
      this.running = false
      return
    }
    // Its tab hidden (display:none), or taken off the page: no drawing, not even a playing animation, which would
    // otherwise keep the graphics card busy for a view nobody sees. It sleeps with its frame still owed; the
    // ModelView's ResizeObserver wakes it when the tab is shown again (resize -> invalidate), and the time asleep
    // isn't a frame (wake). Crash report 029178a0, 5 Nov 2026.
    if (!canvasShown(this.canvas)) {
      this.dirty = true
      this.running = false
      return
    }
    this.frameId = requestAnimationFrame(this.loop)
    const dt = Math.min(this.clock.getDelta(), 0.1)
    let animating = false
    if (this.state.fly) animating = this.updateFly(dt) || this.dirty
    else animating = this.controls.update() || false
    if (this.action && !this.action.paused && this.mixer) {
      this.mixer.update(dt)
      animating = true
      this.onFrame?.()
    }
    if (!this.dirty && !animating) {
      // Still for a second (long enough for the controls' easing to settle): sleep.
      if (++this.idleFrames >= IDLE_FRAMES) {
        cancelAnimationFrame(this.frameId)
        this.running = false
      }
      return
    }
    this.idleFrames = 0
    this.dirty = false
    if (animating) {
      this.selection?.update()
      for (const h of this.normalHelpers) h.update()
    }
    this.render()
  }

  render(): void {
    const r = this.renderer
    const size = r.getSize(new Vector2())
    const w = size.x
    const h = size.y
    const hasCompare = !!this.compareObject && this.compareMode !== 'off'
    if (hasCompare && this.compareMode === 'side') {
      // Committed version on the left, working copy on the right; one camera.
      r.setScissorTest(true)
      this.camera.aspect = w / 2 / h
      this.camera.updateProjectionMatrix()
      this.content.visible = false
      this.compareContent.visible = true
      r.setViewport(0, 0, w / 2, h)
      r.setScissor(0, 0, w / 2, h)
      r.render(this.scene, this.camera)
      this.content.visible = true
      this.compareContent.visible = false
      r.setViewport(w / 2, 0, w / 2, h)
      r.setScissor(w / 2, 0, w / 2, h)
      r.render(this.scene, this.camera)
      r.setScissorTest(false)
      r.setViewport(0, 0, w, h)
    } else {
      this.camera.aspect = w / h
      this.camera.updateProjectionMatrix()
      const showOld = hasCompare && this.showCompare
      this.content.visible = !showOld
      this.compareContent.visible = showOld
      r.render(this.scene, this.camera)
    }
  }

  // A PNG of what's on screen (base64, without the data: prefix).
  capture(): string {
    this.render()
    return this.renderer.domElement.toDataURL('image/png').replace(/^data:image\/png;base64,/, '')
  }

  dispose(): void {
    this.disposed = true
    cancelAnimationFrame(this.frameId)
    const c = this.canvas
    c.removeEventListener('keydown', this.onKeyDown)
    c.removeEventListener('keyup', this.onKeyUp)
    c.removeEventListener('blur', this.onBlur)
    c.removeEventListener('pointerdown', this.onPointerDown)
    c.removeEventListener('pointermove', this.onPointerMove)
    c.removeEventListener('pointerup', this.onPointerUp)
    c.removeEventListener('wheel', this.onWheel)
    this.stopAnimation()
    this.clearSelection()
    this.controls.dispose()
    for (const h of this.helpers.children) (h as unknown as { dispose?: () => void }).dispose?.()
    for (const t of this.envs.values()) t.dispose()
    for (const t of this.ownedEnv) t.dispose()
    this.pmrem.dispose()
    this.renderer.dispose()
    this.renderer.forceContextLoss()
  }
}
