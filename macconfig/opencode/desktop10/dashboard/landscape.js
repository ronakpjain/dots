// Moby at dusk. Draw on a tiny pixel grid and let CSS scale it up.
(() => {
  const canvas = document.getElementById('scene');
  const ctx = canvas.getContext('2d');
  let seed = 10;
  function random() {
    seed = seed * 16807 % 2147483647;
    return seed / 2147483647;
  }
  function rect(x, y, w, h, color) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  }
  function gradient(y, height, colors) {
    const fill = ctx.createLinearGradient(0,y,0,y+height);
    colors.forEach((c,i) => fill.addColorStop(i/(colors.length-1),c));
    rect(0,y,360,height,fill);
  }
  function star(x,y,c) {
    rect(x-1,y,3,1,c);
    rect(x,y-1,1,3,c);
  }
  const cream = '#ffecbf', peach = '#fab387', ink = '#171d3b';
  gradient(0,58,['#292747','#453c72','#825885','#df7d8e',peach]);
  const glow = ctx.createRadialGradient(211,50,16,211,50,84);
  glow.addColorStop(0,'#ff9955a8');
  glow.addColorStop(1,'#fa937400');
  rect(0,0,360,58,glow);
  for (let i=0;i<106;i++) {
    const x=90+random()*270, y=random()*35;
    if (i%15) rect(x,y,1,1,'#f5e0dc88');
    else star(x,y,cream);
  }
  for (let y=-17;y<10;y++) {
    const r=Math.round(Math.sqrt(17*17-y*y));
    rect(211-r,48+y,2*r+1,1,y<0?cream:'#ffd89f');
  }
  for (const [x,y,w] of [[115,32,32],[165,44,33],[191,51,19],[222,40,34],
                           [285,20,22],[315,26,31],[144,25,22],[231,15,15]]) {
    for(let i=0;i<9;i++) rect(x+random()*w*.7,y-random()*4,w*.33,3,y<30?'#99648b':'#d77a8b');
    rect(x-3,y+2,w+6,1,peach);
    rect(x+4,y+4,w*.37,1,'#ffb08e');
  }
  // Distant islands and a lighthouse on the headland.
  for(let x=0;x<360;x++) {
    const h=Math.max(0,Math.abs(x-213)*.13-4+Math.sin(x*.12)*2+random());
    rect(x,58-h,1,h,'#80547d');
  }
  for(let x=50;x<182;x++) {
    const h=(182-x)*.24+Math.sin(x*.3)*1.3+random();
    rect(x,58-h,1,h,'#413764');
  }
  rect(149,38,6,14,'#433960');
  rect(150,38,4,13,'#e3a298');
  rect(152,38,2,13,'#935576');
  rect(149,43,6,3,'#a65273');
  rect(148,37,8,2,ink);
  rect(149,33,6,4,ink);
  rect(150,34,4,3,cream);
  rect(148,32,8,1,ink);
  rect(150,30,4,2,ink);
  rect(152,28,1,2,ink);
  for (const [x,y] of [[187,25],[196,21],[236,31],[242,27]]) {
    rect(x,y,2,1,ink);
    rect(x+2,y+1,1,1,ink);
    rect(x+3,y,2,1,ink);
  }

  gradient(58,42,['#9c6c93','#635a95','#43558f','#2c416d','#1c274b']);
  const lights = [];
  for(let i=0;i<470;i++) {
    const x=random()*360, y=random()*42;
    rect(x,58+y,1+random()*12,1,i%2?'#181d4f44':'#b4beff40');
    if (i%9===0) lights.push([x,58+y]);
  }
  for(let i=0;i<135;i++) {
    const y=random()*42;
    rect(208+(random()-.5)*(31+y*.65),58+y,random()*10,1,y<14?'#ffb592':'#ed879684');
    rect(209+(random()-.5)*(12+y*.24),58+y,random()*7,1,y<12?cream:peach);
  }
  function wave(x,y,width,color) {
    rect(x,y,width,1,color);
    rect(x+width,y-1,3,1,color);
    rect(x+width+3,y,4,1,color);
  }
  for (let i=0;i<22;i++) wave(112+random()*244,70+random()*29,3+random()*6,'#89dceb88');
  const background = ctx.getImageData(0,0,360,100);

  // A left-facing blue whale with a warm rim light, flukes and a water spout.
  const whale = new Path2D('M246 60h2v-6h3v-5h4v-4h6v-3h7v-2h13v2h7v3h5v4h4v5h4v4h4v2h6v-3h3v-6h-3v-2h-4v-4h-2v-5h7v1h4v2h3v-4h3v-3h5v-2h6v6h-2v5h-4v3h-4v8h-2v6h-3v5h-5v4h-5v3h-6v3h-8v2h-10v2h-17v-2h-7v-2h-5v-3h-4v-3h-3v-4h-2Z');
  function paint(frame) {
    ctx.putImageData(background,0,0);
    lights.forEach(([x,y],i) => {
      if ((frame+i)%8<3) rect(x,y,3,1,'#cdd6f488');
    });
    ctx.save();
    ctx.translate(0,[0,0,-1,-1,-1,0,0,1,1,1][frame%10]);
    ctx.lineJoin='round';
    ctx.lineWidth=2;
    ctx.strokeStyle=ink;
    ctx.stroke(whale);
    ctx.save();
    ctx.clip(whale);
    gradient(34,48,['#b9eafa','#89cafa','#7799e4','#5269b7','#434b95']);
    rect(250,43,20,3,'#bce9ff');
    rect(251,46,11,3,'#bce9ff');
    rect(248,49,8,5,'#bce9ff');
    rect(246,54,6,6,'#bce9ff');
    rect(245,60,4,5,'#bce9ff');
    rect(258,48,5,2,'#def5ff');
    rect(264,46,3,2,'#def5ff');
    rect(316,48,7,3,'#6482d1');
    rect(312,51,11,15,'#607fca');
    rect(305,62,16,8,'#4b63af');
    for (let x=246;x<305;x++) {
      const y=67+Math.round(5*Math.sin((x-246)*.067));
      rect(x,y,1,20,'#f5e0dc');
      rect(x,y+5,1,15,'#bdc5ee');
    }
    ctx.restore();
    rect(246,65,7,2,ink);
    rect(253,64,3,2,ink);
    rect(256,62,2,3,ink);
    rect(264,62,6,2,'#f59bab');
    if (frame%28===25) rect(263,58,6,2,ink);
    else {
      rect(262,55,7,5,ink);
      rect(263,54,5,7,ink);
      rect(263,55,2,2,'#fff8de');
    }
    ctx.fillStyle='#40589f';
    ctx.fill(new Path2D('M281 63h6v3h5v3h4v4h4v5h-9v-2h-5v-3h-4v-4h-2v-4h1Z'));
    rect(282,64,5,3,'#85aff3');
    rect(286,67,5,3,'#759be3');
    rect(290,70,4,3,'#759be3');
    const water='#a4ebf6';
    rect(269,30,2,8,water);
    rect(267,27,2,6,water);
    rect(264,25,3,4,water);
    rect(258,24,6,3,water);
    rect(255,26,4,3,water);
    rect(254,29,3,2,water);
    rect(271,24,2,9,water);
    rect(273,21,3,5,water);
    rect(276,19,6,3,water);
    rect(282,21,3,3,water);
    rect(284,24,2,3,water);
    for (const [x,y] of [[253,33],[261,18],[271,13],[288,29],[279,26]]) {
      rect(x,y+(frame+x)%5,2,2,'#d8f7ff');
    }
    ctx.restore();
    for(const [x,y,w] of [[235,72,11],[242,76,15],[265,82,20],[294,79,14],[308,72,10]]) {
      wave(x+frame%3,y,w,'#96e6ef');
      wave(x+3,y+2,w+5,'#6595d7');
      rect(x+2,y-2,2,1,'#d1f6ff');
    }
    for(const [x,y] of [[234,68],[253,84],[314,81],[334,65],[184,80],[214,65]]) star(x,y,cream);
  }
  let frame=0;
  paint(frame);
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    setInterval(() => { if (!document.hidden && canvas.clientWidth) paint(++frame); },240);
  }
})();
