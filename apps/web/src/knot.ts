import './knot.css';

// A machined seal inside two independent signature tracks. The edge, inset
// face and tracks are revolved profiles, so the depth buffer owns occlusion.
const sections = 192;
const profile = 16;
const vertex = `#version 300 es
uniform float seconds;
uniform vec2 tilt;
uniform int part;
out vec3 normal;
out vec3 position;
out vec3 detail;

mat2 turn(float a) {
  float s=sin(a), c=cos(a);
  return mat2(c,s,-s,c);
}

// radius, depth, angle of the surface normal. Duplicated corners keep cuts sharp.
const vec3 die[17] = vec3[17](
  vec3(.969,-.132,-1.57),vec3(1.,-.1,0.),vec3(1.,.068,0.),
  vec3(.996,.081,.45),vec3(.984,.094,.98),vec3(.974,.096,1.57),
  vec3(.957,.096,1.57),vec3(.947,.09,2.25),vec3(.94,.082,2.6),
  vec3(.939,.078,1.57),vec3(.756,.078,1.57),vec3(.75,.08,.86),
  vec3(.742,.092,1.12),vec3(.736,.093,1.57),vec3(.727,.09,2.21),
  vec3(.722,.075,1.57),vec3(0.,.075,1.57));

vec3 orient(vec3 p) {
  p.xz = turn(.09*sin(.61*seconds) + tilt.x) * p.xz;
  p.yz = turn(.07*sin(.48*seconds) + tilt.y) * p.yz;
  return p;
}
vec3 mint(vec3 p) {
  p.xy = turn(.065 + .085*sin(seconds*.59)) * p.xy;
  p.xz = turn(.46+.17*sin(.67*seconds)) * p.xz;
  p.yz = turn(-.19+.12*cos(.73*seconds)) * p.yz;
  return p;
}
void main() {
  const float tau = 6.2831853;
  int j = (gl_VertexID/2)%17;
  int section = gl_VertexID/34 + gl_VertexID%2;
  float u = float(section)/${sections}.;
  float a = section==${sections} ? 0. : tau*u;
  vec2 axis = vec2(cos(a),sin(a));
  vec3 p,n;
  if (part==0) {
    vec3 cut=die[j];
    vec2 xy=axis*cut.x;
    p=.684*mint(vec3(xy,cut.y));
    n=mint(vec3(axis*cos(cut.z),sin(cut.z)));
    detail=vec3(xy,cut.y);
  } else {
    float id=part==1 ? 1. : -1.;
    float angle=id*.64+.13*sin(.62*seconds+id)+.055*cos(.36*seconds);
    float pitch=-id*(.89+.082*sin(.79*seconds+id));
    vec3 x=vec3(cos(angle),sin(angle),0.);
    vec3 y=vec3(-x.y*cos(pitch),x.x*cos(pitch),sin(pitch));
    mat3 basis=mat3(x,y,cross(x,y));
    int k=j%16;
    int q=k/4;
    float w=tau*.25*(float(q)+float(k%4)/3.);
    vec2 face=vec2(cos(w),sin(w));
    vec2 corner=vec2(q==0||q==3 ? 1. : -1., q<2 ? 1. : -1.);
    vec2 width=part==1 ? vec2(.021,.036) : vec2(.014,.023);
    vec2 offset=corner*(width-.006)+face*.006;
    float radius=part==1 ? .953 : .861;
    p=basis*vec3(axis*(radius+offset.x),offset.y);
    n=basis*vec3(axis*face.x,face.y);
    detail=vec3(u,offset/width);
  }
  position=orient(p);
  normal=orient(n);
  gl_Position=vec4(position.xy,-.85*position.z,1.-.105*position.z);
}`;

const fragment = `#version 300 es
precision highp float;
precision highp int;
uniform int part;
uniform float seconds;
uniform sampler2D lettering;
in vec3 position;
in vec3 normal;
in vec3 detail;
out vec4 color;
const float tau=6.2831853;
float sat(float x) {return clamp(x,0.,1.);}
float line(float x,float w) {
  float aa=max(.00001,fwidth(x)*.55);
  return 1.-smoothstep(w-aa,w+aa,abs(x));
}
float bell(float x,float w) {return exp(-x*x/(w*w));}
float ticks(float x,float count,float width) {
  float t=x*count;
  float aa=fwidth(t)*.5+.0001;
  return (1.-smoothstep(width-aa,width+aa,abs(fract(t+.5)-.5)))*(1.-smoothstep(.28,.73,aa));
}
float ellipse(vec2 p,vec2 radii) {
  vec2 q=p/radii;
  return (length(q)-1.)*max(.02,length(q))/max(.001,length(q/radii));
}
// Signed distance to both elliptical strokes and the tail of the Qubitcent mark.
float mark(vec2 uv) {
  vec2 p=uv*33.+vec2(20.,20.);
  vec2 q=mat2(.73135,.682,-.682,.73135)*(p-vec2(18.8,18.7));
  float loops=min(abs(ellipse(q,vec2(16.2,13.1))),abs(ellipse(q,vec2(16.2,7.2))))-1.65;
  float tail=max(abs(p.y-29.75)-6.75,(abs(p.x-p.y+1.5)-3.58)*.707);
  return min(loops,tail)/27.;
}
vec3 dieFace(vec3 n,vec3 ray) {
  vec2 p=detail.xy;
  float r=length(p);
  float angle=atan(p.y,p.x+.00001);
  float u=angle/tau;
  float sheen=dot(p,vec2(.8,-.56))+.38*ray.x+.24*sin(seconds*.94);
  float stroke=bell(sheen+.26,.29)+.73*bell(sheen-.84,.18);
  float key=.60+.20*p.y-.10*p.x+.24*stroke-.19*bell(sheen-.26,.14);
  float milling=.034*sin(r*615.)*(1.-smoothstep(.004,.011,fwidth(r)));
  float grain=fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711,.005837))))-.5;
  vec3 silver=vec3(.93,.965,1.)*(key+.057*grain+milling);
  float rim=dot(n,normalize(vec3(-.32,.74,.6)));
  vec3 edge=vec3(.92,.96,1.)*(.26+.42*rim+.5*bell(ray.x-.24,.31)+.52*bell(ray.y+.32,.22));
  float reeds=ticks(u,120.,.32);
  float grooves=line(detail.z+.016,.072);
  vec3 wall=edge*(.42+.49*reeds)+vec3(.20,.22,.235)*sin(120.*angle);
  wall=mix(edge,wall,grooves);
  wall+=vec3(.24,.22,.19)*line(detail.z-.068,.005);
  vec3 body=mix(silver,edge,smoothstep(.936,.955,r));
  body=mix(body,wall,smoothstep(.993,.997,r));
  body*=1.-.65*line(r-.943,.004);
  body+=.27*line(r-.955,.004);
  body*=1.-.58*line(r-.918,.003);
  body*=1.-.65*ticks(u,128.,.11)*line(r-.903,.011);
  vec2 uv=p*vec2(.5,-.5)+.5;
  float ink=texture(lettering,uv).a;
  body=mix(body,vec3(.035,.047,.058),ink);
  body*=1.-.79*line(r-.775,.0035);
  body=mix(body,edge,line(r-.744,.012));
  body+=.32*line(r-.738,.004);
  // Guilloche and the pair of timing tracks engraved into the dark inset.
  float wave=sin(12.*angle+.26*sin(24.*angle));
  float engraved=ticks(r+.026*wave,29.,.09)+ticks(r-.026*wave,29.,.08);
  vec3 field=vec3(.046,.061,.082)+vec3(.107,.116,.127)*(stroke+.66*p.y+.65);
  field+=.026*grain+.046*engraved*smoothstep(.21,.6,r);
  field*=.64+.36*(1.-smoothstep(.65,.73,r));
  field+=.31*ticks(u,128.,.12)*line(r-.683,.019);
  field+=.27*line(r-.657,.0025);
  field+=vec3(.96,.25,.03)*ticks(u,32.,.08)*line(r-.682,.021);
  field*=1.-.83*line(r-.719,.006);
  float glow=pow(max(0.,cos(seconds*tau*.21)),8.);
  float d=mark(vec2(p.x,-p.y));
  float aa=max(.001,fwidth(d)*.56);
  float bevel=1.-smoothstep(.002,.019,abs(d));
  float side=mark(vec2(p.x+.005,-p.y+.005))-d;
  float shadow=mark(vec2(p.x-.018,-p.y-.029));
  field*=.28+.72*smoothstep(-.006,.055,shadow);
  field+=vec3(1.,.23,.02)*(.18+glow*.3)*bell(d,.058);
  field=mix(field,vec3(.54,.108,.025),1.-smoothstep(-aa,aa,shadow));
  vec3 enamel=vec3(.97,.225,.025)+vec3(.20,.195,.047)*(stroke+.6*p.y+.78*glow);
  enamel+=vec3(.4,.28,.16)*bell(sheen+.14,.073);
  enamel+=bevel*(.16-95.*side);
  enamel+=.21*line(d+.012,.0025);
  field=mix(field,enamel,1.-smoothstep(-aa,aa,d));
  return mix(body,field,1.-smoothstep(.719,.725,r));
}
void main() {
  vec3 n=normalize(normal);
  vec3 ray=reflect(normalize(.18*position-vec3(0.,0.,1.)),n);
  if(part==0) {
    color=vec4(dieFace(n,ray),1.);
    return;
  }
  float s=detail.x, x=detail.y, y=detail.z;
  float side=smoothstep(.85,.99,abs(x));
  float rim=smoothstep(.54,.92,abs(y))*smoothstep(.45,.87,abs(x));
  float key=.59+.38*ray.y-.17*ray.x+.26*sin(19.*s+seconds*.75);
  float strip=.9*bell(ray.x+.39,.13)+.6*bell(ray.y-.76,.17);
  float f=(1.-max(n.z,0.));
  float gloss=.53*rim+.38*strip+.29*f*f;
  vec3 tint=vec3(1.,.25,.018);
  float axis=mix(x,y,side);
  float flow=fract((part==1 ? s : -s)-seconds*.21);
  float pulse=bell(flow-.5,.071);
  float trail=bell(flow-.41,.13);
  vec3 metal=part==1 ? vec3(.04,.05,.067)+.20*key+gloss*.62 :
    vec3(.73,.085,.013)+vec3(.41,.33,.055)*key+vec3(1.,.74,.36)*gloss;
  metal*=1.-.76*ticks(s,32.,.011);
  metal+=.2*line(axis-.58,.028);
  metal*=1.-.58*line(axis,.29);
  metal+=tint*(.8+trail)*line(axis,.17);
  metal+=vec3(1.,.70,.27)*pulse*(.59+line(axis,.22));
  metal+=vec3(.66,.33,.08)*ticks(s,128.,.05)*line(axis+.38,.12);
  color=vec4(metal,1.);
}`;

// Draw only the engraving into a one-time transparent mask. The logo,
// machining, light and reflections are computed in object space on the GPU.
function engrave(gl: WebGL2RenderingContext) {
  const plate = document.createElement('canvas');
  plate.width = plate.height = 1024;
  const pen = plate.getContext('2d');
  const texture = gl.createTexture();
  if (!pen || !texture) return null;
  pen.translate(512, 512);
  pen.font = 'bold 38px sans-serif';
  pen.textAlign = 'center';
  pen.textBaseline = 'middle';
  for (let i = 0; i < 4; i++) {
    const word = i % 2 ? 'Q B C T' : 'Q U B I T C E N T';
    const step = i % 2 ? .117 : .079;
    for (let j = 0; j < word.length; j += 2) {
      pen.save();
      pen.rotate((j - (word.length - 1) / 2) * step);
      pen.fillText(word[j]!, 0, -428);
      pen.restore();
    }
    pen.rotate(Math.PI / 4);
    pen.fillRect(-9, -436, 18, 18);
    pen.rotate(Math.PI / 4);
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, plate);
  gl.generateMipmap(gl.TEXTURE_2D);
  return texture;
}
function link(gl: WebGL2RenderingContext) {
  const program = gl.createProgram();
  if (!program) return null;
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type);
    if (!shader) {
      gl.deleteProgram(program);
      return null;
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  gl.useProgram(program);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.CULL_FACE);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  return program;
}

export function mountKnot(root: HTMLElement) {
  const poster = root.querySelector('img');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const { connection } = navigator as Navigator & { connection?: { saveData: boolean } };
  if (!poster || reduced.matches || connection?.saveData || root.querySelector('.knot')) return null;
  if (!window.IntersectionObserver || !window.ResizeObserver) return null;
  const canvas = document.createElement('canvas');
  canvas.className = 'knot';
  canvas.setAttribute('aria-hidden', 'true');
  const gl = canvas.getContext('webgl2', { antialias: true, powerPreference: 'low-power' });
  if (!gl) return null;
  const program = link(gl);
  if (!program) return null;
  const texture = engrave(gl);
  if (!texture) { gl.deleteProgram(program); return null; }
  const time = gl.getUniformLocation(program, 'seconds');
  const part = gl.getUniformLocation(program, 'part');
  const tilt = gl.getUniformLocation(program, 'tilt');
  poster.after(canvas);

  let visible = false;
  let paused = false;
  let destroyed = false;
  let frame = 0;
  let last = 0;
  let elapsed = 0;
  let x = 0, y = 0, goalX = 0, goalY = 0;

  function point(event: PointerEvent) {
    if (paused || !visible || event.pointerType === 'touch') return;
    const bounds = root.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const fraction = (n: number) => Math.min(1, Math.max(0, n)) - .5;
    goalX = -.25 * fraction((event.clientX - bounds.left) / bounds.width);
    goalY = .25 * fraction((event.clientY - bounds.top) / bounds.height);
  }

  function center() {
    goalX = goalY = 0;
  }

  // Project each label anchor from its track using the same model as the vertex shader.
  const leaders = Array.from(root.querySelectorAll('.wires g'), el =>
    ({ path: el.querySelector('path')!, dot: el.querySelector('circle')! }));
  const rotate = (a: number, b: number, t: number) =>
    [a * Math.cos(t) - b * Math.sin(t), a * Math.sin(t) + b * Math.cos(t)] as const;
  function annotate(t: number) {
    leaders.forEach((group, index) => {
      const id = index ? 1 : -1;
      const r = index ? .953 : .861;
      const a = index ? 4.59 : 2.65;
      const pitch = -id * (.89 + .082 * Math.sin(.79 * t + id));
      const angle = id * .64 + .13 * Math.sin(.62 * t + id) + .055 * Math.cos(.36 * t);
      const [tx, ty] = rotate(r * Math.cos(a), r * Math.sin(a) * Math.cos(pitch), angle);
      const [px, depth] = rotate(tx, r * Math.sin(a) * Math.sin(pitch), .09 * Math.sin(.61 * t) + x);
      const [py, pz] = rotate(ty, depth, .07 * Math.sin(.48 * t) + y);
      const scale = 270 / (1 - .105 * pz);
      const cx = (300 + px * scale).toFixed(1);
      const cy = (300 - py * scale).toFixed(1);
      group.path.setAttribute('d', (index ? 'M580 496H484L' : 'M16 97H114L') + cx + ' ' + cy);
      group.dot.setAttribute('cx', cx);
      group.dot.setAttribute('cy', cy);
    });
  }

  const posterAnchors = leaders.map(({ path, dot }) => [path.getAttribute('d')!, dot.getAttribute('cx')!, dot.getAttribute('cy')!] as const);
  const draw = () => {
    annotate(elapsed / 1000);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniform1f(time, elapsed / 1000);
    gl.uniform2f(tilt, x, y);
    for (let i = 0; i < 3; i++) {
      gl.uniform1i(part, i);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, sections * (profile + 1) * 2);
    }
  };

  const resize = () => {
    const size = Math.min(960, Math.round(canvas.clientWidth * Math.min(2, devicePixelRatio)));
    if (!size || destroyed || (canvas.width === size && canvas.height === size)) return;
    canvas.width = canvas.height = size;
    gl.viewport(0, 0, size, size);
    draw();
    root.dataset.knotReady = 'true';
  };

  function tick(now: number) {
    if (!last) last = now;
    if (now - last >= 1000 / 30 - 1) {
      elapsed += Math.min(now - last, 100);
      const ease = 1 - Math.exp((last - now) / 240);
      x += (goalX - x) * ease;
      y += (goalY - y) * ease;
      last = now;
      draw();
    }
    frame = requestAnimationFrame(tick);
  }

  function update() {
    cancelAnimationFrame(frame);
    last = 0;
    if (visible && !document.hidden && !paused && !destroyed) frame = requestAnimationFrame(tick);
  }

  const intersection = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    update();
  });
  const sizes = new ResizeObserver(resize);
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    cancelAnimationFrame(frame);
    intersection.disconnect();
    sizes.disconnect();
    root.removeEventListener('pointermove', point);
    root.removeEventListener('pointerleave', center);
    document.removeEventListener('visibilitychange', update);
    reduced.removeEventListener('change', destroy);
    canvas.removeEventListener('webglcontextlost', destroy);
    delete root.dataset.knotReady;
    leaders.forEach(({ path, dot }, i) => {
      const [d, cx, cy] = posterAnchors[i]!;
      path.setAttribute('d', d);
      dot.setAttribute('cx', cx);
      dot.setAttribute('cy', cy);
    });
    canvas.remove();
    gl.useProgram(null);
    gl.deleteTexture(texture);
    gl.deleteProgram(program);
    if (!gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
  };

  document.addEventListener('visibilitychange', update);
  reduced.addEventListener('change', destroy);
  canvas.addEventListener('webglcontextlost', destroy);
  root.addEventListener('pointermove', point, { passive: true });
  root.addEventListener('pointerleave', center);
  sizes.observe(canvas);
  intersection.observe(canvas);
  resize();
  return {
    pause() { paused = true; update(); },
    resume() { paused = false; update(); },
    destroy,
  };
}
