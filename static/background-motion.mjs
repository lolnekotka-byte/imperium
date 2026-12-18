const scenes = {
  home: {
    arm: [.76,.43,.22,.135], armTravel: [.025,.016],
    cloth: [.22,.77,.23,.33], clothTravel: [.022,.009], banner: [.18,.18,.13,.25],
    prop: [.165,.63,.15,.145], propTravel: [-.014,.013],
    gleam: [.762,.423,.12,.09], accent: [.09,.49,.094,.22], rhythm: 1.03
  },
  setup: {
    arm: [.595,.387,.18,.15], armTravel: [.020,.020],
    cloth: [.15,.65,.16,.34], clothTravel: [.023,.012], banner: [.18,.14,.115,.22],
    prop: [.475,.554,.20,.118], propTravel: [.013,.017],
    gleam: [.37,.42,.175,.13], accent: [.61,.39,.11,.145], rhythm: .88
  },
  scan: {
    arm: [.25,.24,.22,.15], armTravel: [.021,.024],
    cloth: [.851,.578,.17,.29], clothTravel: [.032,.009], banner: [.165,.105,.11,.155],
    prop: [.665,.077,.33,.102], propTravel: [.011,.015],
    gleam: [.71,.071,.29,.103], accent: [.37,.36,.24,.136], rhythm: 1.27
  },
  result: {
    arm: [.64,.543,.30,.16], armTravel: [.020,.019],
    cloth: [.851,.756,.15,.24], clothTravel: [.026,.012], banner: [.17,.15,.12,.22],
    prop: [.787,.399,.20,.12], propTravel: [.014,.011],
    gleam: [.776,.448,.19,.126], accent: [.392,.541,.23,.116], rhythm: .94
  },
  fortune: {
    arm: [.198,.347,.18,.165], armTravel: [.029,.019],
    cloth: [.835,.739,.17,.245], clothTravel: [.027,.009], banner: [.16,.105,.11,.143],
    prop: [.855,.419,.145,.19], propTravel: [-.026,.015],
    gleam: [.172,.352,.153,.147], accent: [.883,.266,.11,.129], rhythm: 1.12
  }
};

const vertexSource = `
attribute vec2 aPosition;
varying vec2 vPosition;
void main() {
  vPosition = vec2(aPosition.x + 1.0, 1.0 - aPosition.y) * .5;
  gl_Position = vec4(aPosition, 0., 1.);
}
`;

const fragmentSource = `
precision mediump float;
varying vec2 vPosition;
uniform sampler2D uPhoto;
uniform vec4 uFrame;
uniform vec4 uArm;
uniform vec4 uCloth;
uniform vec4 uBanner;
uniform vec4 uProp;
uniform vec4 uGleam;
uniform vec4 uAccent;
uniform vec2 uArmTravel;
uniform vec2 uClothTravel;
uniform vec2 uPropTravel;
uniform float uRhythm;
uniform float uTime;

float region(vec2 point, vec4 zone) {
  vec2 d = (point - zone.xy) / zone.zw;
  return 1.0 - smoothstep(.02, 1.0, dot(d,d));
}

void main() {
  vec2 uv = (vPosition - uFrame.xy) / uFrame.zw;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    gl_FragColor = vec4(.106,.047,.027,1.);
    return;
  }

  float t = uTime * uRhythm;
  float armMove = sin(t * 1.40) + .17 * sin(t * 3.10 + .55);
  float clothMove = sin(t * 1.32 - uv.y * 7.0 + .9) + .25 * sin(t * 2.23 + uv.x * 5.0);
  float bannerWave = sin(t * 1.76 - uv.y * 18.0 + uv.x * 9.0);
  float bannerWeight = region(uv,uBanner) * smoothstep(uBanner.y - uBanner.w, uBanner.y, uv.y);

  vec2 sampleAt = uv;
  sampleAt -= uArmTravel * armMove * region(uv,uArm);
  sampleAt -= uPropTravel * sin(t * 1.43 - .76) * region(uv,uProp);
  sampleAt -= uClothTravel * clothMove * region(uv,uCloth);
  sampleAt -= vec2(.016 * bannerWave,.005 * sin(t * 1.28 - uv.y * 8.0)) * bannerWeight;

  vec3 color = texture2D(uPhoto, clamp(sampleAt,0.0,1.0)).rgb;
  float highlights = smoothstep(.36,.88,max(color.r,max(color.g,color.b)));
  float lamps = region(uv,vec4(.875,.106,.169,.164));
  float nearby = region(uv,vec4(.92,.46,.105,.23)) + region(uv,vec4(.062,.53,.095,.21));
  float candlelight = .056 * sin(t * 3.7 + uv.y * 13.0) + .022 * sin(t * 6.0 + uv.x * 9.0);
  float reflectionX = (uv.x - uGleam.x) / uGleam.z;
  float reflectionY = (uv.y - uGleam.y) / uGleam.w;
  float sweep = sin(t * 1.11 - .6) * 1.25;
  float gleam = (1.0 - smoothstep(.055,.33,abs(reflectionX + reflectionY * .48 - sweep))) * region(uv,uGleam);
  float accent = region(uv,uAccent) * (.045 + .040 * sin(t * 2.6 - uv.x * 9.0));
  float brightness = (lamps + nearby * .47) * candlelight + gleam * .26 + accent;
  color += vec3(1.0,.73,.43) * brightness * highlights;
  gl_FragColor = vec4(color,1.0);
}
`;

function compile(gl,type,source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader,source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader,gl.COMPILE_STATUS)) return shader;
  gl.deleteShader(shader);
  return null;
}

function createRenderer(canvas) {
  const gl = canvas.getContext('webgl',{
    alpha:false,antialias:false,depth:false,powerPreference:'low-power',premultipliedAlpha:false
  });
  if (!gl) return null;
  const vertex = compile(gl,gl.VERTEX_SHADER,vertexSource);
  const fragment = compile(gl,gl.FRAGMENT_SHADER,fragmentSource);
  if (!vertex || !fragment) return null;
  const program = gl.createProgram();
  gl.attachShader(program,vertex);
  gl.attachShader(program,fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) return null;
  gl.useProgram(program);

  gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program,'aPosition');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position,2,gl.FLOAT,false,0,0);

  gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  const uniforms = Object.fromEntries([
    'Frame','Arm','Cloth','Banner','Prop','Gleam','Accent','ArmTravel','ClothTravel','PropTravel','Rhythm','Time'
  ].map(name => [name,gl.getUniformLocation(program,'u' + name)]));
  gl.uniform1i(gl.getUniformLocation(program,'uPhoto'),0);

  return {
    load(photo,scene) {
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,photo);
      for (const name of ['Arm','Cloth','Banner','Prop','Gleam','Accent']) {
        gl.uniform4fv(uniforms[name],scene[name.toLowerCase()]);
      }
      gl.uniform2fv(uniforms.ArmTravel,scene.armTravel);
      gl.uniform2fv(uniforms.ClothTravel,scene.clothTravel);
      gl.uniform2fv(uniforms.PropTravel,scene.propTravel);
      gl.uniform1f(uniforms.Rhythm,scene.rhythm);
    },
    resize(width,height,image,desktop) {
      const scale = Math.min(devicePixelRatio,1.25,1200 / Math.max(width,height));
      canvas.width = Math.max(1,Math.round(width * scale));
      canvas.height = Math.max(1,Math.round(height * scale));
      gl.viewport(0,0,canvas.width,canvas.height);
      const ratio = desktop ? height * 1.18 / image.naturalHeight
        : Math.max(width / image.naturalWidth,height / image.naturalHeight);
      const fittedWidth = image.naturalWidth * ratio / width;
      const fittedHeight = image.naturalHeight * ratio / height;
      gl.uniform4f(uniforms.Frame,
        (1 - fittedWidth) * (desktop ? .85 : .5),
        (1 - fittedHeight) * (desktop ? .29 : .32),
        fittedWidth,fittedHeight
      );
    },
    draw(elapsed) {
      gl.uniform1f(uniforms.Time,elapsed);
      gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
    }
  };
}

function populateSparks(stage) {
  const layer = stage.querySelector('.background-sparks');
  const sparks = [
    [7,83,3,8,-1],[18,91,2,11,-7],[29,79,3,10,-4],[43,96,2,7,-5],
    [64,85,2,12,-9],[75,92,4,9,-2],[86,73,2,8,-6],[96,85,3,10,-3],
    [5,64,2,9,-8],[91,58,2,7,-1],[82,97,2,13,-4],[30,99,3,11,-6]
  ];
  for (const [x,y,size,time,offset] of sparks) {
    const spark = document.createElement('i');
    spark.style.setProperty('--x',x + '%');
    spark.style.setProperty('--y',y + '%');
    spark.style.setProperty('--size',size + 'px');
    spark.style.setProperty('--time',time + 's');
    spark.style.setProperty('--offset',offset + 's');
    layer.append(spark);
  }
}

function populateHolidaySnow(stage) {
  const layer = stage.querySelector('.holiday-snow');
  for (let index = 0; index < 34; index++) {
    const nearer = index % 4 === 0;
    const speedVariation = (index * 13 % 19) / 19;
    const duration = nearer ? 10 + speedVariation * 5 : 15 + speedVariation * 9;
    const phase = (index * 29 % 47) / 47;
    const size = nearer ? 17 + speedVariation * 8 : 9 + speedVariation * 6;
    const track = document.createElement('i');
    const flake = document.createElement('span');
    flake.className = 'snowflake';
    for (let axis = 0; axis < 3; axis++) flake.append(document.createElement('b'));
    if (nearer) track.classList.add('near');
    track.style.setProperty('--origin',(-23 + (index * 31 % 53) * 2.36) + '%');
    track.style.setProperty('--size',size + 'px');
    track.style.setProperty('--duration',duration + 's');
    track.style.setProperty('--delay',(-phase * duration) + 's');
    track.style.setProperty('--glow',(.48 + speedVariation * .35).toFixed(2));
    track.style.setProperty('--wind',(.75 + speedVariation * .40).toFixed(2));
    track.append(flake);
    layer.append(track);
  }
}

export function mountBackgroundMotion(stage) {
  populateSparks(stage);
  populateHolidaySnow(stage);
  const canvas = stage.querySelector('.background-motion');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const desktop = matchMedia('(min-width: 850px)');
  const photos = new Map();
  let renderer;
  let activePhoto;
  let activeScene = '';
  let frame = 0;
  let revision = 0;
  let lastDraw = 0;
  let started = 0;

  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
  }
  function resize() {
    if (!renderer || !activePhoto) return;
    const {clientWidth:width,clientHeight:height} = canvas;
    if (!width || !height) return;
    renderer.resize(width,height,activePhoto,desktop.matches);
    renderer.draw((performance.now() - started) / 1000);
  }
  function animate(now) {
    if (now - lastDraw >= 32) {
      renderer.draw((now - started) / 1000);
      lastDraw = now;
    }
    frame = requestAnimationFrame(animate);
  }
  function syncPlayback() {
    stop();
    if (activePhoto && !document.hidden && !reducedMotion.matches) frame = requestAnimationFrame(animate);
  }

  async function update() {
    const screen = stage.dataset.screen;
    const next = ({ faq:'scan', mode:'home', 'strategy-info':'home', 'quick-info':'home' })[screen] ?? screen;
    if (next === activeScene && stage.classList.contains('has-background-motion') && !reducedMotion.matches) return;
    const version = ++revision;
    stop();
    stage.classList.remove('has-background-motion');
    activePhoto = undefined;
    if (reducedMotion.matches || !scenes[next]) return;
    if (renderer === undefined) {
      try { renderer = createRenderer(canvas); } catch { renderer = null; }
    }
    if (!renderer) return;
    let photo = photos.get(next);
    if (!photo) {
      photo = new Image();
      photo.src = '/media/' + next + '.png';
      photos.set(next,photo);
    }
    try { await photo.decode(); } catch { photos.delete(next); return; }
    if (version !== revision) return;
    activePhoto = photo;
    activeScene = next;
    started = performance.now();
    lastDraw = 0;
    renderer.load(photo,scenes[next]);
    resize();
    stage.classList.add('has-background-motion');
    syncPlayback();
  }

  new MutationObserver(update).observe(stage,{attributes:true,attributeFilter:['data-screen']});
  new ResizeObserver(resize).observe(canvas);
  reducedMotion.addEventListener('change',update);
  desktop.addEventListener('change',resize);
  document.addEventListener('visibilitychange',syncPlayback);
  canvas.addEventListener('webglcontextlost',event => {
    event.preventDefault();
    revision++;
    stop();
    renderer = undefined;
    activePhoto = undefined;
    stage.classList.remove('has-background-motion');
  });
  canvas.addEventListener('webglcontextrestored',update);
  void update();
}
