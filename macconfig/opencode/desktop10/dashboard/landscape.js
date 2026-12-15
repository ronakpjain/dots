// A tiny, deterministic dusk scene. Draw once at pixel-art resolution.
(() => {
  const ctx = document.querySelector('#scene').getContext('2d');
  let seed = 10;
  function random() {
    seed = seed * 16807 % 2147483647;
    return seed / 2147483647;
  }
  function rect(x, y, w, h, color) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  }
  const sky = ctx.createLinearGradient(0, 0, 0, 74);
  ['#302d50','#524875','#925c87','#d97a88','#fab387'].forEach((c,i) => sky.addColorStop(i/4,c));
  rect(0,0,360,100,sky);
  const glow = ctx.createRadialGradient(229,49,15,229,49,74);
  glow.addColorStop(0,'#ffa16aba');
  glow.addColorStop(1,'#fa937400');
  rect(0,0,360,100,glow);
  for (let i=0;i<95;i++) {
    const x=100+random()*260, y=random()*36;
    rect(x,y,1,1,i%3 ? '#f5e0dc85':'#f9e2af');
    if (i%15===0) {
      rect(x-1,y,3,1,'#ffcfac');
      rect(x,y-1,1,3,'#ffcfac');
    }
  }
  for (let y=-18;y<=18;y++) {
    const r=Math.round(Math.sqrt(18*18-y*y));
    rect(229-r,45+y,2*r+1,1,y<1?'#ffedbd':y<9?'#ffdb9f':'#ffbd8d');
  }
  // Long lit edges and low, broken clouds cut through the sun.
  for (const [x,y,w] of [[118,32,40],[177,39,24],[250,26,44],[295,16,24],[319,38,48],
                          [190,46,34],[235,49,47],[205,54,61],[151,23,16]]) {
    for (let i=0;i<8;i++) rect(x+random()*w*.65,y-random()*4,w*(.16+random()*.25),3,'#ba728d');
    rect(x-5,y+2,w+8,1,'#ffb08e');
    rect(x+4,y+4,w*.37,1,'#ffb08e');
  }
  function ridge(points, shadow, light) {
    for (let i=1;i<points.length;i++) {
      const [a,b]=points[i-1], [c,d]=points[i];
      for(let x=a;x<c;x++) {
        const y=b+(d-b)*(x-a)/(c-a)+random()*1.5;
        rect(x,y,1,100,shadow);
        if (light && (x<229)===(d>b)) rect(x,y,1,1+random()*4,light);
      }
    }
  }
  ridge([[0,55],[129,32],[153,48],[174,35],[185,45],[192,41],[219,61],[245,56],
         [263,44],[276,51],[319,28],[340,45],[360,39]],'#805883','#c0798c');
  ridge([[0,54],[140,42],[164,59],[185,52],[211,64],[223,67],[247,62],[272,55],
         [293,57],[311,44],[339,53],[360,41]],'#584a76','#936287');
  rect(0,68,360,32,'#80618f');
  for (let i=0;i<180;i++) {
    const y=random()*31;
    rect(225+(random()-.5)*(40+y*4),68+y,random()*13,1,'#b27896');
    rect(226+(random()-.5)*(6+y),68+y,random()*8,1,i%3?'#fab387':'#ffdaaa');
  }
  function pine(x,y,h,color) {
    rect(x-1,y-h,2,h,color);
    for (let j=0;j<5;j++) {
      const span=Math.round(h*(.06+j*.034));
      for (let k=0;k<span;k++) {
        rect(x-k,y-h+j*h*.145+k,2*k+1,2,color);
        if (k>1) rect(x-k-1,y-h+j*h*.145+k+2,2*k+3,1,color);
      }
    }
  }
  for (const side of [-1,1]) {
    for (let j=0;j<2;j++) {
      const ink=j?'#2b2949':'#403960';
      for (let i=0;i<140;i++) {
        const x=226+side*(18+i+j*14), y=74+13*j-i*.19+Math.sin(i/8)*2;
        rect(x,y,side,100,ink);
        if(random()<.38) pine(x,y,3+random()*Math.min(19,i/2),ink);
      }
    }
  }
  const dark='#19192c';
  ridge([[0,78],[110,72],[151,82],[172,85],[198,99],[210,104],[233,101],[254,89],
         [264,86],[271,81],[299,81],[318,76],[347,75],[360,71]],dark,'#584366');
  for(const [x,y,h] of [[122,80,44],[144,84,33],[155,90,18],[169,88,24],[181,96,13],
                        [320,80,24],[331,78,46],[342,77,32],[355,77,62]]) pine(x,y,h,dark);
  for(let i=0;i<65;i++) rect(251+random()*70,87+random()*12,1+random()*4,1,'#352c45');
  for(let i=0;i<23;i++) rect(270+random()*37,81+random()*3,1+random()*5,1,'#925e72');
  for(let i=0;i<29;i++) rect(245+random()*82,66+random()*21,1,1,i%4?'#fab387':'#f9e2af');

  // The agent, watching the lake.
  const peach='#fab387', sun='#ffe5bd', shade='#bf716a';
  rect(286,46,2,8,dark);
  rect(285,44,4,4,shade);
  rect(285,44,3,3,sun);
  rect(280,68,14,12,dark);
  rect(281,70,11,9,shade);
  rect(281,70,8,7,peach);
  rect(275,76,7,6,dark);
  rect(276,77,4,3,peach);
  rect(284,76,6,6,dark);
  rect(285,77,4,3,peach);
  rect(292,72,4,8,dark);
  rect(293,73,2,5,shade);
  rect(279,68,16,3,'#f38ba8');
  rect(294,69,6,2,'#d65b80');
  rect(299,67,6,2,'#f38ba8');
  rect(275,53,22,15,dark);
  rect(277,51,18,18,dark);
  rect(273,57,26,7,dark);
  rect(276,54,20,12,shade);
  rect(278,52,16,15,shade);
  rect(276,54,17,11,peach);
  rect(278,52,14,14,peach);
  rect(278,52,14,1,sun);
  rect(276,54,2,10,sun);
  rect(278,56,13,8,dark);
  rect(280,58,2,4,sun);
  rect(286,58,2,4,sun);
  rect(295,58,3,5,peach);
})();
