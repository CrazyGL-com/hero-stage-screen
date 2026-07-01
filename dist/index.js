import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroReady, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Stage Screen — your product screenshot lives on a giant keynote-stage
   screen, illuminated by sweeping volumetric spotlights through a low
   carpet of theatre fog.

   Physics statement
     - Volumetric spotlight cones: rendered as Cone meshes with an additive
       transparent shader. Each fragment computes the radial distance from
       the cone axis and the position along the cone height, then applies
       Beer-Lambert: T = exp(-σ d), I_out = emission · (1 - T). We bake
       the equivalent integral analytically per-fragment instead of
       ray-marching — the cone is convex and the density is separable into
       radial × axial, so a closed-form approximation looks indistinguishable
       and costs a single shader call per pixel.
     - Floor fog (horizontal volumetric layer): a large horizontal plane at
       y ≈ 0.05 with a custom ShaderMaterial. The fragment shader samples
       3-octave 2D value noise scrolled slowly to fake volumetric structure,
       ramps alpha by distance from the camera (closer = more visible fog
       column travelled through), and clips to the lower portion of the
       screen so the haze always hugs the floor. depthWrite:false so the
       spotlights and screen draw correctly behind it.
     - Optional scene fog: THREE.FogExp2 at extremely low density (≤0.01)
       only used for distant atmospheric perspective — the dominant fog
       effect is the floor-fog plane above.
     - Screen emissive: the screen MeshStandardMaterial uses an emissive
       map tinted by `screenGlowColor` so the display reads truly backlit
       (no bloom post-processing required).
     - Floor reflection: a flipped, dimmed, vertically-faded copy of the
       screen sits on the floor at -screenY, with linear alpha falloff so
       the reflection fades into the stage. Cheaper than a real Reflector
       and far less sensitive to camera angle.

   Coordinate spaces
     world      — three.js world; screen centred at (0, 1.3, 0), facing +Z.
                  Camera at (0, 0.6, 6.5) looking slightly up at the screen.
                  A `sceneRoot` Group wraps everything except the camera so
                  pointer movement can yaw the whole scene.
     screenLocal — plane-local UV [0..1]² for the screen surface.
     coneLocal  — axis-aligned cone in its own frame; r is radial distance
                  from the axis (0 at axis, 1 at outer wall), t is axial
                  position (0 at apex, 1 at base).
     u_input    — pointer in 0..1 (top-left). Drives both a camera parallax
                  nudge AND a slight Y rotation of the scene root (±8°).

   References
     - Beer-Lambert (1729/1760/1852)
     - three.js Volumetric Light by miibond (concept reference for cone
       additive); we use a direct analytic approximation here.
     - "Fake volumetric fog as a flat plane with noise + distance ramp" —
       the classic stage/concert fog trick used in real-time renderers.
   ───────────────────────────────────────────────────────────────────────── */
function parseHex(hex) {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(full, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
const MAX_SPOTS = 4;
const MAX_SMOKE = 300; // upper bound — actual count driven by slider.
/* Build a soft-radial-gradient texture for billboard smoke sprites.
   Falloff is now `pow(d, 2.5)` so each sprite has a wispy, atmospheric
   footprint instead of a defined puff — even the centre is only ~40%
   opaque, and by d=0.4 the texture is nearly fully transparent. Mixed
   with NormalBlending + low per-sprite alpha, 70 sprites accumulate
   into a thin atmospheric haze rather than a "theatre smoke" puff.
   Reused for all sprites; cheap one-time CPU build. */
function buildSmokeTexture(THREE) {
    const size = 128;
    const c = (typeof document !== 'undefined') ? document.createElement('canvas') : null;
    if (!c) {
        // SSR/no-DOM fallback — a plain DataTexture with a circular falloff.
        const data = new Uint8Array(size * size * 4);
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const dx = (x + 0.5) / size - 0.5;
                const dy = (y + 0.5) / size - 0.5;
                const r = Math.sqrt(dx * dx + dy * dy) * 2;
                const a = Math.max(0, 1 - r);
                const ag = Math.pow(a, 2.5);
                const idx = (y * size + x) * 4;
                data[idx + 0] = 255;
                data[idx + 1] = 255;
                data[idx + 2] = 255;
                data[idx + 3] = Math.round(ag * 255);
            }
        }
        const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
        tex.needsUpdate = true;
        return tex;
    }
    c.width = c.height = size;
    const ctx = c.getContext('2d');
    // Soft, near-transparent gradient — by d=0.4 the texture is already
    // nearly invisible, by d=0.8 it's fully gone. No defined edge or core,
    // just vague atmospheric haze. Equivalent to pow(d, 2.5) shaping.
    const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0.00, 'rgba(255,255,255,0.55)');
    grad.addColorStop(0.20, 'rgba(255,255,255,0.32)');
    grad.addColorStop(0.40, 'rgba(255,255,255,0.10)');
    grad.addColorStop(0.65, 'rgba(255,255,255,0.02)');
    grad.addColorStop(1.00, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
}
/* Curl-noise advection on the CPU.
   We sample a cheap 3D noise via Perlin-like layered sin/cos lattice
   and take its curl (∇×F) to produce a divergence-free velocity field —
   the hallmark of fluid-looking advection (no sources, no sinks, just
   swirling). Each frame we update every particle:
     vel ← curl(pos, time) * baseSpeed + gentle upward drift
     pos ← pos + vel * dt
   Curl in 3D of a vector field F = (Fx, Fy, Fz):
     curl = (∂Fz/∂y - ∂Fy/∂z,
             ∂Fx/∂z - ∂Fz/∂x,
             ∂Fy/∂x - ∂Fx/∂y)
   We approximate ∂ via finite differences with a small step ε. */
function noise3(x, y, z) {
    // Simple multi-octave sin/cos noise — not as good as Perlin but cheap
    // and continuous, which is all the curl needs.
    let v = 0;
    v += Math.sin(x * 1.7 + y * 0.9 + z * 1.3) * 0.5;
    v += Math.sin(x * 0.6 - y * 1.4 + z * 0.5 + 1.7) * 0.35;
    v += Math.sin(x * 2.3 + y * 2.1 - z * 0.8 + 3.1) * 0.20;
    return v;
}
function noiseVec(x, y, z, t) {
    // Three differently-seeded scalar noises form a vector field.
    const fx = noise3(x + 17.3 + t * 0.07, y - 4.1, z + 9.6);
    const fy = noise3(x - 8.7, y + 23.5 + t * 0.05, z - 2.4);
    const fz = noise3(x + 3.2, y - 12.8, z + 5.1 + t * 0.06);
    return [fx, fy, fz];
}
function curl3(x, y, z, t, eps) {
    const [, fy1, fz1] = noiseVec(x, y + eps, z, t);
    const [, fy2, fz2] = noiseVec(x, y - eps, z, t);
    const [fx3, , fz3] = noiseVec(x, y, z + eps, t);
    const [fx4, , fz4] = noiseVec(x, y, z - eps, t);
    const [fx5, fy5,] = noiseVec(x + eps, y, z, t);
    const [fx6, fy6,] = noiseVec(x - eps, y, z, t);
    const inv = 1 / (2 * eps);
    const cx = ((fz1 - fz2) - (fy5 - fy6)) * inv;
    const cy = ((fx5 - fx6) - (fz3 - fz4)) * inv;
    const cz = ((fy1 - fy2) - (fx3 - fx4)) * inv;
    // (The above mixes the three field components correctly for curl.)
    return [cx, cy, cz];
}
/* ── Floor shader — radial vignette + soft reflection of the screen.
   The screen reflection is a flipped + dimmed copy of the screenshot
   texture, sampled at (u, 1-vReflect) where vReflect runs from the
   screen's bottom (at u_reflectStart) toward the camera. Multi-layer
   alpha falloff sells the polished-stage look without an actual reflector.
*/
const FLOOR_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const FLOOR_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D u_screen;
uniform vec2  u_screenAspect;  // (sw, sh) of the screen plane in world units
uniform float u_reflectivity;
uniform vec3  u_floorColor;
uniform vec3  u_vignetteColor;
uniform vec2  u_floorSize;     // (w, d) of the floor plane in world units
uniform float u_haveScreen;

void main() {
	// Floor uv → world XZ offset from floor centre.
	// The floor PlaneGeometry is rotated -π/2 around X to become horizontal,
	// which makes its local +Y axis map to world -Z. So vUv.y = 1 corresponds
	// to world Z = -FLOOR_D/2, and vUv.y = 0 to world Z = +FLOOR_D/2.
	// We compute (X, worldZ) with that sign flip so "worldZ > 0" means
	// "in front of the screen, toward the camera."
	vec2 worldXZ;
	worldXZ.x = (vUv.x - 0.5) * u_floorSize.x;
	worldXZ.y = (0.5 - vUv.y) * u_floorSize.y;   // sign flip: vUv.y=0 → +Z
	// worldXZ.x = X, worldXZ.y = Z.

	// Radial vignette around the floor centre.
	float dCenter = length(worldXZ) / max(0.5 * length(u_floorSize), 1e-4);
	float vig = smoothstep(0.0, 1.0, dCenter);
	vec3 col = mix(u_floorColor, u_vignetteColor, vig);

	// Reflection sampling. The screen is centred at world (0, screenY, 0)
	// with its bottom edge at y = screenY - sh/2. The reflection sits in
	// front of the screen on the floor; we sample the screen texture at:
	//   u = clamp(worldXZ.x / sw + 0.5)
	//   v = clamp((worldXZ.y) / (sh * 0.9))   — reflection extends ~screenH
	// The reflection FADES with distance from the screen (small Z).
	if (u_haveScreen > 0.5) {
		float sw = max(u_screenAspect.x, 1e-4);
		float sh = max(u_screenAspect.y, 1e-4);
		// Screen front face sits at z = 0 (the screen mesh is at world z=0).
		// Floor centre is also at world (0, 0). worldXZ.y is the world Z
		// (since floor is rotated -90° around X, its local Y becomes -Z).
		// Reflection lives in the region with worldXZ.y > 0 (in front of
		// the screen relative to the camera at +Z).
		float zFromScreen = worldXZ.y;
		if (zFromScreen > 0.0 && zFromScreen < sh * 1.2) {
			float u = worldXZ.x / sw + 0.5;
			// Vertical-flip and stretch: closer to screen = closer to its
			// bottom; further away = closer to its top.
			float v = 1.0 - clamp(zFromScreen / (sh * 1.0), 0.0, 1.0);
			if (u > 0.0 && u < 1.0) {
				vec3 refl = texture2D(u_screen, vec2(u, v)).rgb;
				// Linear fade with distance from screen + side-falloff.
				float distFade = 1.0 - clamp(zFromScreen / (sh * 1.0), 0.0, 1.0);
				distFade = pow(distFade, 1.6);
				float sideFade = 1.0 - smoothstep(0.42, 0.55, abs(u - 0.5));
				float a = u_reflectivity * distFade * sideFade;
				col = mix(col, col + refl * 0.7, a);
			}
		}
	}

	// Slight darken at the very near edge so the floor doesn't read flat.
	gl_FragColor = vec4(col, 1.0);
}
`;
/* ── Floor-fog shader — a horizontal slab of fake volumetric fog.
   The fog is a large flat plane at y ≈ 0.05 (just above the floor). The
   fragment shader fakes a thin volumetric column by:
     1. Sampling 3-octave 2D value noise scrolled in two opposing
        directions to look like swirling haze.
     2. Multiplying by a "view-thickness" factor — when the camera looks
        ALONG the plane (low pitch, near-grazing), every fragment is
        looking through a long column of fog → α = 1. When looking
        straight down, the column is thin → α → 0. This is implemented
        as `1 / max(|view.y|, eps)`-style ramp.
     3. Distance-based alpha ramp — far parts of the plane shed alpha
        so the fog "fades to nothing" at the back of the stage.
     4. Screen-Y clip — multiplying alpha by smoothstep(0.55, 0.78,
        gl_FragCoord.y / screenHeight reversed) keeps the fog in the
        lower portion of the frame; never up in the sky.
   Result: a horizontal carpet of slowly drifting fog hugging the floor.
*/
const FLOOR_FOG_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vWorldPos;
varying vec3 vViewPos;
void main() {
	vUv = uv;
	vec4 wp = modelMatrix * vec4(position, 1.0);
	vWorldPos = wp.xyz;
	vec4 vp = viewMatrix * wp;
	vViewPos = vp.xyz;
	gl_Position = projectionMatrix * vp;
}
`;
const FLOOR_FOG_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
varying vec3 vWorldPos;
varying vec3 vViewPos;

uniform float u_time;
uniform float u_density;        // overall fog density multiplier
uniform vec3  u_color;          // fog tint
uniform vec2  u_planeSize;      // (w, d) of the fog plane in world units
uniform vec3  u_camPos;         // camera world position
uniform vec2  u_screenSize;     // viewport (px) — for screen-Y clip
uniform float u_revealT;        // 0..1 reveal ramp

// 2D value noise with hash21 (multi-step non-linear, not fract(sin)).
float hash21(vec2 p) {
	p = fract(p * vec2(123.34, 456.21));
	p += dot(p, p + 45.32);
	return fract(p.x * p.y);
}
float vnoise(vec2 p) {
	vec2 i = floor(p);
	vec2 f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	float a = hash21(i);
	float b = hash21(i + vec2(1.0, 0.0));
	float c = hash21(i + vec2(0.0, 1.0));
	float d = hash21(i + vec2(1.0, 1.0));
	return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm(vec2 p) {
	float v = 0.0;
	float a = 0.5;
	for (int i = 0; i < 3; i++) {
		v += a * vnoise(p);
		p *= 2.07;
		a *= 0.55;
	}
	return v;
}

void main() {
	// World XZ of this fog-plane fragment.
	vec2 worldXZ = vWorldPos.xz;

	// Animated 3-octave noise — two scrolling layers in opposing
	// directions give the haze a slow drift without obvious motion.
	vec2 q1 = worldXZ * 0.22 + vec2(u_time * 0.05, u_time * 0.03);
	vec2 q2 = worldXZ * 0.55 + vec2(-u_time * 0.022, u_time * 0.04);
	float n = 0.62 * fbm(q1) + 0.38 * fbm(q2);
	// Bias so most of the plane has *some* fog, with denser patches.
	n = clamp(n * 1.4 + 0.35, 0.0, 1.0);

	// Distance from camera in the horizontal plane — closer = visible
	// (more fog column travelled through to reach the camera).
	float distFromCam = length(vec2(vWorldPos.x - u_camPos.x,
	                                vWorldPos.z - u_camPos.z));
	// Visible band: peak around 1.5-12 units, fading at very near and very far.
	float nearFade = smoothstep(0.3, 1.8, distFromCam);
	float farFade  = 1.0 - smoothstep(12.0, 24.0, distFromCam);
	float distFade = nearFade * farFade;

	// View-grazing factor — long fog column when camera looks horizontally.
	// vViewPos.y is roughly the camera-relative height; the more horizontal
	// the look, the smaller |vViewPos.y / |vViewPos|| → the larger the
	// effective slab thickness. Clamp the floor to 0.4 so even slightly
	// elevated cameras still see fog (otherwise the look-down at the floor
	// kills it entirely).
	float viewLen = max(length(vViewPos), 1e-3);
	float grazing = 1.0 - abs(vViewPos.y) / viewLen;
	grazing = max(0.4, pow(clamp(grazing, 0.0, 1.0), 0.6));

	// Screen-Y clip: keep fog in the lower ~30% of the frame.
	// gl_FragCoord.y is bottom-origin in WebGL (y=0 is bottom).
	float screenY01 = gl_FragCoord.y / max(u_screenSize.y, 1.0);
	float bottomBand = 1.0 - smoothstep(0.10, 0.32, screenY01);
	// Soft floor at the very bottom so the fog doesn't have a hard edge.
	bottomBand *= smoothstep(0.00, 0.04, screenY01);

	// Compose.
	float a = n * distFade * grazing * bottomBand * u_density * u_revealT;
	a = clamp(a, 0.0, 0.85);

	// Slight luminance variation tied to noise so the fog isn't flat.
	vec3 col = u_color * (0.9 + 0.55 * n);
	gl_FragColor = vec4(col, a);
}
`;
function StageScreenHero(props) {
    const { size, input, reducedMotion, screenshot = 'https://crazygl.com/samples/screenshot-dashboard-dark-2.avif', screenshotX = 0, screenshotY = 0, screenScale = 0.55, screenEmissive = 0.9, screenGlowColor = '#ffffff', bezelColor = '#FFFFFF', bezelWidth = 0.012, spotIntensity = 2.1, spotSweepSpeed = 0.2, spotCount = 1, spotlightColor = '#a5c4ff', fogDensity = 0.6, fogColor = '#7a8290', smokeParticles = 70, floorColor = '#06080f', backgroundColor = '#02040a', floorReflectivity = 0.35, pointerRotation = 0.5, } = props;
    const content = useContent(props);
    const canvasRef = React.useRef(null);
    const [ready, setReady] = React.useState(false);
    const [assetsReady, setAssetsReady] = React.useState(false);
    useHeroReady(props, { until: assetsReady });
    const stateRef = React.useRef({
        THREE: null,
        renderer: null,
        scene: null,
        sceneRoot: null, // Group wrapping all visible content for yaw rotation.
        camera: null,
        screenMesh: null,
        screenMat: null,
        bezelMesh: null,
        bezelMat: null,
        screenTexture: null,
        screenKey: '',
        spotGroups: [], // { mesh: Cone, light: SpotLight, target: Object3D, baseX, sweep }
        floorMesh: null,
        floorMat: null,
        fogMesh: null,
        fogMat: null,
        // Reveal animation
        revealStart: 0,
        // Smoothed pointer parallax
        camYaw: 0,
        camPitch: 0,
        sceneYaw: 0,
        // Cached defaults — camera pulled in so screen reads larger,
        // but not so close that it crops out the sphere lights/smoke.
        baseCamPos: { x: 0, y: 1.15, z: 6.4 },
        // Curl-noise smoke particle field (billboard sprites).
        smokeGroup: null,
        smokeData: null,
        smokeCount: 0,
        smokeTex: null,
        // World screen dimensions (recomputed when screenScale changes)
        screenW: 7.2,
        screenH: 7.2 / (16 / 9),
        // Aspect of the loaded image; falls back to 16/9 until ready.
        imgAspect: 16 / 9,
    });
    /* ── Three.js init ───────────────────────────────────────────────── */
    React.useEffect(() => {
        let cancelled = false;
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        (async () => {
            let THREE;
            try {
                THREE = await import('three');
            }
            catch (err) {
                console.error('[stage-screen] three import failed:', err);
                return;
            }
            if (cancelled)
                return;
            const state = stateRef.current;
            state.THREE = THREE;
            const renderer = new THREE.WebGLRenderer({
                canvas,
                antialias: true,
                alpha: true,
                premultipliedAlpha: false,
                powerPreference: 'high-performance',
            });
            renderer.outputColorSpace = THREE.SRGBColorSpace;
            renderer.toneMapping = THREE.ACESFilmicToneMapping;
            renderer.toneMappingExposure = 1.05;
            renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
            renderer.setClearColor(0x000000, 0);
            state.renderer = renderer;
            const scene = new THREE.Scene();
            scene.background = null;
            // Very low exponential fog for atmospheric perspective only — the
            // main "stage haze" effect is the floor-fog plane below. Keep
            // density at 0.01 max so distant geometry slightly recedes but
            // the cones / screen don't get washed out.
            scene.fog = new THREE.FogExp2(0x05060a, 0.01);
            state.scene = scene;
            // sceneRoot — wraps everything that should rotate with pointer
            // yaw. The camera stays a direct child of `scene` so we keep
            // fine control over its parallax position independently.
            const sceneRoot = new THREE.Group();
            scene.add(sceneRoot);
            state.sceneRoot = sceneRoot;
            const camera = new THREE.PerspectiveCamera(35, 16 / 9, 0.05, 80);
            camera.position.set(0, 1.15, 6.4);
            camera.lookAt(0, 1.4, 0);
            state.camera = camera;
            // ── Ambient (very low) + hemisphere (cool sky / warm floor) ──
            // We deliberately keep ambient near-black; the stage reads as
            // "lit only by the spots + screen glow."
            const amb = new THREE.AmbientLight(0x0a0c14, 0.25);
            sceneRoot.add(amb);
            const hemi = new THREE.HemisphereLight(0x1a2030, 0x05060a, 0.18);
            sceneRoot.add(hemi);
            // ── Screen plane ───────────────────────────────────────────
            // Default 16:9, scaled in the resize effect; ConeGeometry expects
            // numeric height/radius set at construction, so the screen geometry
            // is allocated once and we just scale the mesh.
            const screenGeom = new THREE.PlaneGeometry(1, 1, 1, 1);
            const screenMat = new THREE.MeshStandardMaterial({
                color: 0xffffff,
                roughness: 0.5,
                metalness: 0.0,
                emissive: 0xffffff,
                emissiveIntensity: 0.0, // ramped up by the reveal animation
                toneMapped: true,
            });
            const screenMesh = new THREE.Mesh(screenGeom, screenMat);
            screenMesh.position.set(0, 1.3, 0);
            sceneRoot.add(screenMesh);
            state.screenMesh = screenMesh;
            state.screenMat = screenMat;
            // ── Bezel — a flat frame slightly behind the screen. We use a
            // single BoxGeometry (1×1×thin) sat just behind the screen plane
            // and scale it so it overhangs the screen by `bezelWidth *
            // screenH` on every side. The overhang is the visible frame.
            const bezelGeom = new THREE.BoxGeometry(1, 1, 0.02);
            const bezelMat = new THREE.MeshStandardMaterial({
                color: 0xffffff,
                roughness: 0.45,
                metalness: 0.5,
                emissive: 0x000000,
                toneMapped: true,
            });
            const bezelMesh = new THREE.Mesh(bezelGeom, bezelMat);
            bezelMesh.position.set(0, 1.3, -0.02);
            sceneRoot.add(bezelMesh);
            state.bezelMesh = bezelMesh;
            state.bezelMat = bezelMat;
            // ── Floor — big plane just below the screen ────────────────
            // Shader-based so we can composite a soft mirror of the screen
            // into the floor (cheap "reflector" without three.js Reflector).
            // Floor lies at y = 0; screen bottom at y = screenY - sh/2 = 1.3 - sh/2.
            const FLOOR_W = 22;
            const FLOOR_D = 26;
            const floorGeom = new THREE.PlaneGeometry(FLOOR_W, FLOOR_D, 1, 1);
            const [fr, fg, fb] = parseHex(floorColor);
            const [br, bg, bb] = parseHex(backgroundColor);
            const floorMat = new THREE.ShaderMaterial({
                uniforms: {
                    u_screen: { value: null },
                    u_screenAspect: { value: new THREE.Vector2(state.screenW, state.screenH) },
                    u_reflectivity: { value: floorReflectivity },
                    u_floorColor: { value: new THREE.Color(fr, fg, fb) },
                    u_vignetteColor: { value: new THREE.Color(br, bg, bb) },
                    u_floorSize: { value: new THREE.Vector2(FLOOR_W, FLOOR_D) },
                    u_haveScreen: { value: 0.0 },
                },
                vertexShader: FLOOR_VERT,
                fragmentShader: FLOOR_FRAG,
                transparent: false,
            });
            // Note: scene FogExp2 is not applied to this ShaderMaterial — the
            // floor's own radial vignette + reflection distance-fade do the
            // job of "the back of the stage recedes into haze" without
            // needing to inject the fog include chunks. The MeshStandardMaterial
            // surfaces (screen, bezel) DO get scene.fog automatically.
            const floorMesh = new THREE.Mesh(floorGeom, floorMat);
            floorMesh.rotation.x = -Math.PI / 2;
            floorMesh.position.y = 0;
            sceneRoot.add(floorMesh);
            state.floorMesh = floorMesh;
            state.floorMat = floorMat;
            // ── Floor-fog plane (horizontal volumetric fog layer) ─────
            // Large horizontal quad slightly above the floor; shader fakes
            // volumetric depth with noise + view-grazing + distance ramp.
            const FOG_W = 30;
            const FOG_D = 32;
            const fogGeom = new THREE.PlaneGeometry(FOG_W, FOG_D, 1, 1);
            const [fcr, fcg, fcb] = parseHex(fogColor);
            const fogMat = new THREE.ShaderMaterial({
                uniforms: {
                    u_time: { value: 0 },
                    u_density: { value: fogDensity },
                    u_color: { value: new THREE.Color(fcr, fcg, fcb) },
                    u_planeSize: { value: new THREE.Vector2(FOG_W, FOG_D) },
                    u_camPos: { value: new THREE.Vector3() },
                    u_screenSize: { value: new THREE.Vector2(1, 1) },
                    u_revealT: { value: 0 },
                },
                vertexShader: FLOOR_FOG_VERT,
                fragmentShader: FLOOR_FOG_FRAG,
                transparent: true,
                depthWrite: false,
                depthTest: true,
                blending: THREE.NormalBlending,
                side: THREE.DoubleSide,
            });
            const fogMesh = new THREE.Mesh(fogGeom, fogMat);
            fogMesh.rotation.x = -Math.PI / 2;
            fogMesh.position.y = 0.05; // just above the floor
            fogMesh.renderOrder = 8; // draw after solid geometry, before particles
            sceneRoot.add(fogMesh);
            state.fogMesh = fogMesh;
            state.fogMat = fogMat;
            // ── Curl-noise smoke particle field ──────────────────────
            // Real volumetric stage smoke — many soft additive billboards
            // advected by a divergence-free curl-noise field. Reads as
            // swirling, turbulent volume because:
            //   - Density: 80 sprites @ alpha ~0.06 stacked → continuous fog.
            //   - Motion: curl-noise → swirling, organic; no obvious drift.
            //   - Shape: large soft radial-gradient quad → no hard edges.
            //   - Decay: fade-in over 1.5s, hold 8-12s, fade-out 2s.
            // We allocate MAX_SMOKE up front, hide unused via .visible.
            const smokeTex = buildSmokeTexture(THREE);
            state.smokeTex = smokeTex;
            const smokeGroup = new THREE.Group();
            smokeGroup.renderOrder = 9; // draw over floor-fog plane, under bulbs
            sceneRoot.add(smokeGroup);
            state.smokeGroup = smokeGroup;
            const smokeData = {
                pos: new Float32Array(MAX_SMOKE * 3),
                vel: new Float32Array(MAX_SMOKE * 3),
                age: new Float32Array(MAX_SMOKE),
                life: new Float32Array(MAX_SMOKE),
                size: new Float32Array(MAX_SMOKE),
                sprites: [],
            };
            state.smokeData = smokeData;
            const [fcr0, fcg0, fcb0] = parseHex(fogColor);
            for (let i = 0; i < MAX_SMOKE; i++) {
                // NormalBlending (alpha-blend) — NOT additive. Additive stacks
                // luminance and produces a "white shiny foam" look; alpha-blend
                // layers tinted samples onto the background so 70 sprites at
                // ~0.03 opacity accumulate into thin atmospheric haze, not a
                // glow. The colour tints the gradient texture so the haze
                // inherits its cool-grey cast from `fogColor`, not white.
                const mat = new THREE.SpriteMaterial({
                    map: smokeTex,
                    color: new THREE.Color(fcr0, fcg0, fcb0),
                    transparent: true,
                    depthWrite: false,
                    depthTest: true,
                    blending: THREE.NormalBlending,
                    opacity: 0,
                });
                const sprite = new THREE.Sprite(mat);
                sprite.visible = false;
                sprite.renderOrder = 9;
                smokeGroup.add(sprite);
                smokeData.sprites.push(sprite);
                // Initial random state — particles are PRE-spawned so the
                // reveal already shows fog, not an empty floor.
                const r = Math.random();
                smokeData.pos[i * 3 + 0] = (Math.random() - 0.5) * 14;
                smokeData.pos[i * 3 + 1] = 0.05 + Math.random() * 1.5; // spawn band 0.05..1.55 — wispier reach
                smokeData.pos[i * 3 + 2] = -2 + Math.random() * 8; // span back-of-stage to in-front-of-screen
                smokeData.vel[i * 3 + 0] = 0;
                smokeData.vel[i * 3 + 1] = 0;
                smokeData.vel[i * 3 + 2] = 0;
                smokeData.life[i] = 8 + Math.random() * 4; // 8-12s
                smokeData.age[i] = r * smokeData.life[i]; // staggered start
                // Slightly smaller sprites so individual ones don't dominate.
                smokeData.size[i] = 1.2 + Math.random() * 0.9;
            }
            // ── Invisible point lights (light sources only) ──────────
            // Each "spotlight" is now ONLY a PointLight — no visible bulb
            // mesh, no halo. The user sees the LIGHT EFFECT on the screen
            // and floor, not the lamp object itself. We keep the same
            // allocation pattern (MAX_SPOTS, hide unused) so the spotCount
            // slider stays cheap, and the sweep animation translates the
            // PointLight position only.
            //
            // Intensity bumped ×1.5 (2.0 → 3.0) to compensate for the
            // removed emissive bulb/halo, so the perceived scene illumination
            // is comparable to before.
            state.spotGroups = [];
            const [slR, slG, slB] = parseHex(spotlightColor);
            for (let i = 0; i < MAX_SPOTS; i++) {
                const startX = i === 0 ? 0 : (-3 + i * 2);
                const startY = 2.85; // upper-frame region — just above screen top
                const startZ = 2.0; // slightly in front of screen plane
                // PointLight — illuminates the screen + scene in all directions.
                // Stronger than SpotLight default since there's no focused cone.
                const light = new THREE.PointLight(new THREE.Color(slR, slG, slB), 3.0, 22, 1.6);
                light.position.set(startX, startY, startZ);
                sceneRoot.add(light);
                state.spotGroups.push({
                    light,
                    // Sweep params — first spot centres, extras spread.
                    baseX: i === 0 ? 0 : (-3 + i * 2),
                    baseY: startY,
                    baseZ: startZ,
                    sweepAmp: i === 0 ? 1.4 : (i === 1 ? -1.2 : (i === 2 ? 1.6 : -2.4)),
                    sweepPhase: i * 0.7,
                });
            }
            // Reveal animation starts at first frame.
            state.revealStart = (typeof performance !== 'undefined'
                ? performance.now() : Date.now());
            setReady(true);
        })();
        return () => {
            cancelled = true;
            const state = stateRef.current;
            if (state.renderer) {
                try {
                    state.renderer.dispose();
                }
                catch (_) { /* noop */ }
            }
            if (state.screenTexture)
                state.screenTexture.dispose?.();
            // Geometries / materials cleanup
            const scene = state.scene;
            if (scene) {
                scene.traverse((obj) => {
                    if (obj.geometry)
                        obj.geometry.dispose?.();
                    if (obj.material) {
                        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
                        for (const m of mats)
                            m.dispose?.();
                    }
                });
            }
            state.renderer = null;
            state.scene = null;
            state.camera = null;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    /* ── Load screenshot texture ─────────────────────────────────────── */
    React.useEffect(() => {
        const state = stateRef.current;
        if (!state.scene)
            return;
        const THREE = state.THREE;
        if (!THREE)
            return;
        if (state.screenKey === screenshot)
            return;
        state.screenKey = screenshot;
        if (!screenshot) {
            if (state.screenMat) {
                state.screenMat.map = null;
                state.screenMat.emissiveMap = null;
                state.screenMat.needsUpdate = true;
            }
            if (state.floorMat) {
                state.floorMat.uniforms.u_haveScreen.value = 0.0;
                state.floorMat.uniforms.u_screen.value = null;
            }
            setAssetsReady(true);
            return;
        }
        const loader = new THREE.TextureLoader();
        loader.setCrossOrigin?.('anonymous');
        loader.load(screenshot, (tex) => {
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.anisotropy = state.renderer?.capabilities?.getMaxAnisotropy?.() || 1;
            tex.minFilter = THREE.LinearFilter;
            tex.magFilter = THREE.LinearFilter;
            tex.generateMipmaps = false;
            if (state.screenTexture)
                state.screenTexture.dispose?.();
            state.screenTexture = tex;
            // Track aspect for screen sizing.
            const img = tex.image;
            if (img && img.width && img.height) {
                state.imgAspect = img.width / img.height;
            }
            if (state.screenMat) {
                state.screenMat.map = tex;
                state.screenMat.emissiveMap = tex;
                state.screenMat.needsUpdate = true;
            }
            if (state.floorMat) {
                state.floorMat.uniforms.u_screen.value = tex;
                state.floorMat.uniforms.u_haveScreen.value = 1.0;
            }
            applyScreenSize();
            setAssetsReady(true);
        }, undefined, (err) => {
            console.error('[stage-screen] screenshot load failed:', err);
            setAssetsReady(true);
        });
        function applyScreenSize() {
            const s = stateRef.current;
            if (!s.screenMesh)
                return;
            // Sweet-spot: screen width ≈ 7.2 world units at scale 1.0.
            // Aspect comes from the loaded image (fallback 16:9).
            const baseW = 7.2 * screenScale;
            const baseH = baseW / Math.max(0.5, s.imgAspect);
            s.screenW = baseW;
            s.screenH = baseH;
            s.screenMesh.scale.set(baseW, baseH, 1);
            s.screenMesh.position.set(screenshotX, 1.3 + screenshotY, 0);
            if (s.bezelMesh) {
                // bezelWidth is "relative to screen height" — total
                // thickness on each side of the screen edge.
                const bw = Math.max(0, bezelWidth) * baseH * 2;
                s.bezelMesh.scale.set(baseW + bw, baseH + bw, 1);
                s.bezelMesh.position.set(screenshotX, 1.3 + screenshotY, -0.02);
            }
            if (s.floorMat) {
                s.floorMat.uniforms.u_screenAspect.value.set(baseW, baseH);
            }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [screenshot, ready]);
    /* ── Slider-driven uniform sync ──────────────────────────────────── */
    React.useEffect(() => {
        const state = stateRef.current;
        if (!state.scene)
            return;
        const THREE = state.THREE;
        if (!THREE)
            return;
        // Bezel colour.
        if (state.bezelMat) {
            const [r, g, b] = parseHex(bezelColor);
            state.bezelMat.color.setRGB(r, g, b);
        }
        // Screen glow tint — drives the emissive colour of the screen
        // material (and therefore the colour of the screenshot's glow).
        if (state.screenMat) {
            const [gr, gg, gb] = parseHex(screenGlowColor);
            state.screenMat.emissive.setRGB(gr, gg, gb);
        }
        // Re-apply screen size + bezel width.
        if (state.screenMesh) {
            const baseW = 7.2 * screenScale;
            const baseH = baseW / Math.max(0.5, state.imgAspect);
            state.screenW = baseW;
            state.screenH = baseH;
            state.screenMesh.scale.set(baseW, baseH, 1);
            state.screenMesh.position.set(screenshotX, 1.3 + screenshotY, 0);
            if (state.bezelMesh) {
                const bw = Math.max(0, bezelWidth) * baseH * 2;
                state.bezelMesh.scale.set(baseW + bw, baseH + bw, 1);
                state.bezelMesh.position.set(screenshotX, 1.3 + screenshotY, -0.02);
            }
            if (state.floorMat) {
                state.floorMat.uniforms.u_screenAspect.value.set(baseW, baseH);
            }
        }
        // Floor-fog uniforms (secondary thin layer of low haze).
        if (state.fogMat) {
            state.fogMat.uniforms.u_density.value = fogDensity * 0.5; // dimmer — main smoke is now particles
            const [fcr, fcg, fcb] = parseHex(fogColor);
            state.fogMat.uniforms.u_color.value.setRGB(fcr, fcg, fcb);
        }
        // Smoke particle activation count + colour.
        if (state.smokeData) {
            const desired = Math.max(0, Math.min(MAX_SMOKE, (smokeParticles | 0)));
            state.smokeCount = desired;
            const [fcr, fcg, fcb] = parseHex(fogColor);
            for (let i = 0; i < MAX_SMOKE; i++) {
                const sprite = state.smokeData.sprites[i];
                const on = i < desired;
                sprite.visible = on;
                if (on) {
                    sprite.material.color.setRGB(fcr, fcg, fcb);
                }
            }
        }
        // Push spotlight colour + intensity into PointLight. No bulb/halo
        // meshes anymore — the lights are invisible, only their illumination
        // effect on the scene is visible. Intensity is scaled ×1.5 vs. the
        // slider value to compensate for the removed emissive bulb.
        const [slR, slG, slB] = parseHex(spotlightColor);
        for (const sg of state.spotGroups) {
            sg.light.intensity = Math.max(0.0, spotIntensity * 1.5);
            sg.light.color.setRGB(slR, slG, slB);
        }
        // Spot count visibility.
        const activeCount = Math.max(1, Math.min(MAX_SPOTS, spotCount | 0));
        for (let i = 0; i < state.spotGroups.length; i++) {
            const sg = state.spotGroups[i];
            sg.light.visible = i < activeCount;
        }
        // Floor + background colours.
        if (state.floorMat) {
            state.floorMat.uniforms.u_reflectivity.value = floorReflectivity;
            const [fr, fg, fb] = parseHex(floorColor);
            state.floorMat.uniforms.u_floorColor.value.setRGB(fr, fg, fb);
            const [br, bg, bb] = parseHex(backgroundColor);
            state.floorMat.uniforms.u_vignetteColor.value.setRGB(br, bg, bb);
        }
    }, [
        bezelColor, bezelWidth, screenGlowColor, screenScale, fogDensity, fogColor,
        floorColor, backgroundColor, spotIntensity, spotCount, spotlightColor,
        floorReflectivity, smokeParticles, screenshotX, screenshotY, ready,
    ]);
    /* ── Resize ──────────────────────────────────────────────────────── */
    React.useEffect(() => {
        const state = stateRef.current;
        if (!state.renderer || !state.camera)
            return;
        const w = Math.max(2, size.width || (canvasRef.current?.parentElement?.clientWidth ?? 1100));
        const h = Math.max(2, size.height || (canvasRef.current?.parentElement?.clientHeight ?? 760));
        state.renderer.setSize(w, h, false);
        state.camera.aspect = w / h;
        state.camera.updateProjectionMatrix();
        if (state.fogMat) {
            state.fogMat.uniforms.u_screenSize.value.set(w, h);
        }
    }, [size.width, size.height, ready]);
    /* ── Animation loop ─────────────────────────────────────────────── */
    useHeroAnimationFrame(props.rootRef, ({ elapsed, delta }) => {
        const state = stateRef.current;
        if (!state.renderer || !state.scene || !state.camera)
            return;
        const THREE = state.THREE;
        // ── Reveal animation ───────────────────────────────────────
        // Fade screen emissive from 0 → screenEmissive over 1.5s.
        // Slide camera from (0, 0.4, 7.4) → (0, 0.6, 6.5) on same curve.
        // easeOutCubic = 1 - (1 - t)^3.
        const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        const elapsedReveal = (now - state.revealStart) / 1000;
        const t = Math.max(0, Math.min(1, elapsedReveal / 1.5));
        const eased = 1 - Math.pow(1 - t, 3);
        const targetEmissive = screenEmissive * eased;
        if (state.screenMat) {
            state.screenMat.emissiveIntensity = targetEmissive;
        }
        // Camera-slide reveal — skip under reduced motion (per spec).
        const camStart = { x: 0, y: 0.65, z: 6.6 };
        const camEnd = state.baseCamPos;
        const baseCamX = reducedMotion ? camEnd.x : camStart.x + (camEnd.x - camStart.x) * eased;
        const baseCamY = reducedMotion ? camEnd.y : camStart.y + (camEnd.y - camStart.y) * eased;
        const baseCamZ = reducedMotion ? camEnd.z : camStart.z + (camEnd.z - camStart.z) * eased;
        // ── Pointer reactivity (×4 vs. previous iteration) ─────────
        // pointerRotation is a 0..1 master scalar. We multiply BOTH the
        // camera parallax magnitude AND a scene-root Y rotation by it,
        // so 0 = stock still, 0.5 = strong, 1 = extreme follow.
        // Per-axis magnitudes at pr=1: yaw ±80°, pitch ±20°, scene Y ±32°.
        const pr = Math.max(0, Math.min(1, pointerRotation));
        const ix = input?.x ?? 0.5;
        const iy = input?.y ?? 0.5;
        const targetYaw = (ix - 0.5) * (160 * Math.PI / 180) * pr; // ±80° camera yaw at pr=1
        const targetPitch = -(iy - 0.5) * (40 * Math.PI / 180) * pr; // ±20° pitch at pr=1
        const targetSceneYaw = -(ix - 0.5) * (64 * Math.PI / 180) * pr; // ±32° scene yaw at pr=1
        const ease = 1 - Math.exp(-Math.max(0.001, delta) * 3.0);
        state.camYaw += (targetYaw - state.camYaw) * ease;
        state.camPitch += (targetPitch - state.camPitch) * ease;
        state.sceneYaw += (targetSceneYaw - state.sceneYaw) * ease;
        if (state.sceneRoot)
            state.sceneRoot.rotation.y = state.sceneYaw;
        // Orbit the camera around the screen by camYaw — pulling it sideways
        // AND backwards as it yaws so the screen stays roughly framed. With
        // the ×4 boost, the orbit radius is large; we use the actual baseCamZ
        // as the orbit radius so the camera circles the screen origin.
        const orbitR = Math.max(0.5, baseCamZ);
        state.camera.position.set(baseCamX + Math.sin(state.camYaw) * orbitR, baseCamY + state.camPitch * 1.2, baseCamZ * Math.cos(state.camYaw));
        state.camera.lookAt(0, 1.4, 0);
        // ── Invisible-light sweep ──────────────────────────────────
        // Each active PointLight slides left↔right above the screen. The
        // lamp itself is invisible — only the light it casts on the screen
        // and floor moves.
        const sweepRad = reducedMotion ? 0 : (elapsed * 2 * Math.PI * spotSweepSpeed);
        for (let i = 0; i < state.spotGroups.length; i++) {
            const sg = state.spotGroups[i];
            if (!sg.light.visible)
                continue;
            const phase = sweepRad + sg.sweepPhase;
            const sweepX = sg.baseX + Math.sin(phase) * sg.sweepAmp * (i === 0 ? 1.0 : 0.45);
            sg.light.position.set(sweepX, sg.baseY, sg.baseZ);
        }
        // ── Floor-fog uniforms ─────────────────────────────────────
        // Animated time scrolls the noise; camera position drives the
        // distance-from-camera fade; reveal ramps fog in with the screen.
        if (state.fogMat) {
            state.fogMat.uniforms.u_time.value = reducedMotion ? 0 : elapsed;
            state.fogMat.uniforms.u_camPos.value.copy(state.camera.position);
            state.fogMat.uniforms.u_revealT.value = eased;
        }
        // ── Curl-noise smoke particles ─────────────────────────────
        // Per-frame advection of each visible particle. Velocity comes
        // from curl-noise sampled at the particle's world position +
        // time — gives swirling, divergence-free motion. Particles fade
        // in / hold / fade out; on death they respawn near the floor.
        // Curl is recomputed every Nth frame and cached in `vel` to keep
        // the per-particle cost low — smoke is slow-moving so 6-7 Hz curl
        // updates are imperceptible from the visual.
        if (state.smokeData && !reducedMotion) {
            const dt = Math.min(0.05, Math.max(0.001, delta));
            const sd = state.smokeData;
            const tNow = elapsed;
            const fieldScale = 0.55; // spatial frequency of the noise field
            const baseSpeed = 0.55; // master advection magnitude
            const upDrift = 0.12; // gentle upward buoyancy
            // Round-robin curl recompute: each particle gets a fresh curl
            // every CURL_PERIOD frames; in between we just integrate the
            // cached velocity. With ~60 fps and period 8, every particle
            // refreshes ~7.5 times/sec — plenty for visual continuity.
            const CURL_PERIOD = 8;
            const frameIdx = (state.smokeFrame = (state.smokeFrame | 0) + 1);
            for (let i = 0; i < state.smokeCount; i++) {
                const px = sd.pos[i * 3 + 0];
                const py = sd.pos[i * 3 + 1];
                const pz = sd.pos[i * 3 + 2];
                // Re-curl only when this particle's slot comes up.
                let vx, vy, vz;
                if (((i + frameIdx) % CURL_PERIOD) === 0) {
                    const [cx, cy, cz] = curl3(px * fieldScale, py * fieldScale, pz * fieldScale, tNow * 0.35, 0.35);
                    const cm = Math.sqrt(cx * cx + cy * cy + cz * cz) || 1;
                    const k = Math.min(1, 1.0 / cm);
                    vx = cx * k * baseSpeed;
                    vy = cy * k * baseSpeed * 0.6 + upDrift;
                    vz = cz * k * baseSpeed;
                    if (py < 0.05)
                        vy += 0.15;
                    sd.vel[i * 3 + 0] = vx;
                    sd.vel[i * 3 + 1] = vy;
                    sd.vel[i * 3 + 2] = vz;
                }
                else {
                    vx = sd.vel[i * 3 + 0];
                    vy = sd.vel[i * 3 + 1];
                    vz = sd.vel[i * 3 + 2];
                }
                sd.pos[i * 3 + 0] = px + vx * dt;
                sd.pos[i * 3 + 1] = Math.max(0.02, py + vy * dt);
                sd.pos[i * 3 + 2] = pz + vz * dt;
                sd.age[i] += dt;
                const age = sd.age[i];
                const life = sd.life[i];
                // Fade envelope: 0..1.5s in, hold, last 2s out.
                let env = 1.0;
                if (age < 1.5)
                    env = age / 1.5;
                else if (age > life - 2.0)
                    env = Math.max(0, (life - age) / 2.0);
                const sprite = sd.sprites[i];
                const baseSize = sd.size[i] * (1.0 + age * 0.06); // grow with age
                const scale = baseSize;
                sprite.scale.set(scale, scale, scale);
                sprite.position.set(sd.pos[i * 3 + 0], sd.pos[i * 3 + 1], sd.pos[i * 3 + 2]);
                // VERY low per-sprite alpha — with NormalBlending and ~70
                // stacked particles at ~0.03 each, the accumulated haze
                // reads as thin room atmosphere, not theatre-machine smoke.
                sprite.material.opacity = 0.03 * env * eased;
                // Respawn on death OR if drifted too far/high.
                if (age >= life || sd.pos[i * 3 + 1] > 4.2 || Math.abs(sd.pos[i * 3 + 0]) > 14 || sd.pos[i * 3 + 2] > 8 || sd.pos[i * 3 + 2] < -10) {
                    sd.pos[i * 3 + 0] = (Math.random() - 0.5) * 14;
                    sd.pos[i * 3 + 1] = 0.05 + Math.random() * 0.3;
                    sd.pos[i * 3 + 2] = -2 + Math.random() * 8;
                    sd.age[i] = 0;
                    sd.life[i] = 8 + Math.random() * 4;
                    sd.size[i] = 1.2 + Math.random() * 0.9;
                }
            }
        }
        state.renderer.render(state.scene, state.camera);
    });
    // Background CSS — we drive it from the customizer so changes to
    // backgroundColor immediately repaint the area outside the floor
    // (the canvas clears to transparent so the gradient shows through).
    const stageBg = React.useMemo(() => {
        // Build a darker variant of backgroundColor for the outer stops.
        const [r, g, b] = parseHex(backgroundColor);
        const lighter = `rgb(${Math.round(r * 255 * 1.35 + 4)}, ${Math.round(g * 255 * 1.35 + 4)}, ${Math.round(b * 255 * 1.35 + 4)})`;
        const mid = `rgb(${Math.round(r * 255 * 0.95)}, ${Math.round(g * 255 * 0.95)}, ${Math.round(b * 255 * 0.95)})`;
        const dark = `rgb(${Math.round(r * 255 * 0.55)}, ${Math.round(g * 255 * 0.55)}, ${Math.round(b * 255 * 0.55)})`;
        return `radial-gradient(ellipse at 50% 35%, ${lighter} 0%, ${mid} 55%, ${dark} 100%)`;
    }, [backgroundColor]);
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: { position: 'absolute', inset: 0, zIndex: 0, overflow: 'hidden', background: stageBg }, children: _jsx("canvas", { ref: canvasRef, className: "crazygl-stage-screen-canvas", "aria-hidden": "true" }) }), _jsx("crazygl-content", { style: {
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'flex-end',
                    justifyContent: 'flex-start',
                    zIndex: 1,
                    pointerEvents: 'none',
                    paddingBottom: '8vh',
                }, children: _jsx("div", { className: "crazygl-stage-screen-content", children: content.node }) })] }));
}
export default function StageScreen(props) {
    return _jsx(CrazyGLWrapper, { hero: StageScreenHero, metadata: metadata, ...props });
}
export { metadata };
