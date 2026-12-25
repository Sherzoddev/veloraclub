// Illustrated presenter. viewBox 0 0 600 1000. All motion comes from params.
const lerp=(a,b,k)=>a+(b-a)*k;
function girl(p){
 const {mo=0,mw=.6,blink=0,tilt=0,bob=0,brow=0,gx=0,gy=0,sway=0,arm='none',ak=0,wave=0,smile=.6}=p;
 const eye=(cx,s)=>{const h=22*(1-blink); const ly=250, L=cx-29,R=cx+29;
  const out=s<0?L:R, inn=s<0?R:L;
  const top=`M${out} ${ly-2} Q${cx+s*6} ${ly-6-h*1.65} ${inn} ${ly+3}`, bot=`Q${cx+s*2} ${ly+4+h*.95} ${out} ${ly-2}Z`;
  const id='e'+(s<0?'l':'r');
  return `<clipPath id="${id}"><path d="${top}${bot}"/></clipPath>
  <path d="${top}${bot}" fill="#fff"/>
  <g clip-path="url(#${id})"><rect x="${cx-40}" y="${ly-40}" width="80" height="30" fill="#B9A6B8" opacity=".35"/>
   <circle cx="${cx+gx*7}" cy="${ly-1+gy*4}" r="19" fill="url(#iris)"/><circle cx="${cx+gx*7}" cy="${ly-1+gy*4}" r="9.5" fill="#160B08"/>
   <circle cx="${cx+gx*7+5.5}" cy="${ly-8+gy*4}" r="5.6" fill="#fff"/><circle cx="${cx+gx*7-6}" cy="${ly+6+gy*4}" r="2.2" fill="#fff" opacity=".75"/></g>
  <path d="M${out-(-s)*-1*0} ${ly-2} Q${cx+s*6} ${ly-6-h*1.65} ${inn} ${ly+3}" fill="none" stroke="#1B0E0C" stroke-width="6.5" stroke-linecap="round"/>
  <path d="M${out} ${ly-2} q${s*7} -4 ${s*12} -${11*(1-blink)+0}" fill="none" stroke="#1B0E0C" stroke-width="5" stroke-linecap="round"/>
  <path d="M${out-s*8} ${ly-9*(1-blink)} q${s*4} -6 ${s*8} -${11*(1-blink)}" fill="none" stroke="#1B0E0C" stroke-width="3.6" stroke-linecap="round"/>
  ${blink<.6?`<path d="M${out-s*4} ${ly-27} Q${cx+s*4} ${ly-50} ${inn+s*4} ${ly-20}" fill="none" stroke="#B9745A" stroke-width="2.4" stroke-linecap="round" opacity=".7"/>`:''}
  <path d="M${cx+s*31} ${203-brow*7} Q${cx+s*12} ${183-brow*9} ${cx-s*25} ${198-brow*7} Q${cx+s*10} ${191-brow*8} ${cx+s*31} ${203-brow*7}Z" fill="#2C1812" stroke="#3A2119" stroke-width="3" stroke-linejoin="round"/>`};
 // mouth
 const W=lerp(21,35,mw)+smile*3*(1-mo*.5), O=mo*25, my=337, up=smile*5;
 const mouth= O<1.6
 ? `<path d="M${300-W} ${my-up} Q${300-W*.45} ${my-9} 300 ${my-5} Q${300+W*.45} ${my-9} ${300+W} ${my-up} Q300 ${my+17} ${300-W} ${my-up}Z" fill="#C4424E"/>
    <path d="M${300-W-2} ${my-up-1} Q300 ${my+9} ${300+W+2} ${my-up-1}" fill="none" stroke="#7E1F2B" stroke-width="3" stroke-linecap="round"/>
    <path d="M288 ${my+7} q12 4 24 0" stroke="#F2A0A4" stroke-width="3" fill="none" stroke-linecap="round" opacity=".7"/>`
 : `<path d="M${300-W} ${my-up*.6} Q${300-W*.45} ${my-10} 300 ${my-6} Q${300+W*.45} ${my-10} ${300+W} ${my-up*.6} Q${300+W*.8} ${my+O*.9+9} 300 ${my+O+11} Q${300-W*.8} ${my+O*.9+9} ${300-W} ${my-up*.6}Z" fill="#C4424E"/>
    <clipPath id="mi"><path d="M${300-W+6} ${my-up*.5} Q300 ${my-4} ${300+W-6} ${my-up*.5} Q${300+W*.68} ${my+O*.85} 300 ${my+O+2} Q${300-W*.68} ${my+O*.85} ${300-W+6} ${my-up*.5}Z"/></clipPath>
    <g clip-path="url(#mi)"><rect x="250" y="300" width="100" height="90" fill="#4A0E18"/><rect x="${300-W}" y="${my-12}" width="${2*W}" height="${13+Math.min(6,O*.25)}" rx="5" fill="#fff"/><ellipse cx="300" cy="${my+O+6}" rx="${W*.6}" ry="${O*.45}" fill="#E0606C"/></g>`;
 const sw=sway*9;
 const hand=(x,y,rot,point)=>`<g transform="translate(${x} ${y}) rotate(${rot})">
   ${point?`<path d="M-24 40 C-34 6 -26 -22 -6 -26 L6 -30 C10 -62 14 -92 20 -106 C25 -116 40 -112 39 -100 C38 -78 34 -50 32 -30 C46 -20 46 14 34 40Z" fill="url(#skin)"/>
     <path d="M20 -106 C25 -116 40 -112 39 -100 l-1 9 q-10 5 -19 1Z" fill="#B3202F"/>
     <path d="M32 -28 q14 4 10 18 q-4 10 -18 6 M42 -8 q8 8 0 18 q-8 6 -18 1 M38 14 q4 10 -6 14 q-8 2 -14 -2" fill="none" stroke="#C98263" stroke-width="3" stroke-linecap="round"/>
     <path d="M-20 -6 C-8 -18 6 -12 14 0" fill="none" stroke="#C98263" stroke-width="3" stroke-linecap="round"/>`
   :`<path d="M-26 46 C-36 10 -36 -10 -26 -22 L24 -24 C36 -8 36 14 26 46Z" fill="url(#skin)"/>
     ${[[-22,-62,-12],[-7,-76,-4],[9,-74,4],[23,-58,12]].map(([a,b,r])=>`<g transform="rotate(${r} ${a} -20)"><rect x="${a-8}" y="${b}" width="16" height="${-b-6}" rx="8" fill="url(#skin)"/><path d="M${a-6} ${b+15} v-8 a6 6 0 0 1 12 0 v8 q-6 4 -12 0Z" fill="#B3202F"/></g>`).join('')}
     <g transform="rotate(-48 -26 6)"><rect x="-36" y="-34" width="17" height="52" rx="8.5" fill="url(#skin)"/></g>
     <path d="M-14 6 q14 10 30 0" fill="none" stroke="#C98263" stroke-width="2.6" stroke-linecap="round"/>`}</g>`;
 let front='';
 if(arm==='point'&&ak>0){ const hx=lerp(430,505,ak), hy=lerp(980,640,ak)+bob, r=lerp(20,38,ak);
  front=`<path d="M${hx-40} ${hy+44} C${hx-60} ${hy+130} ${hx-70} ${hy+210} ${hx-52} ${hy+262} C${hx-34} ${hy+306} ${hx+46} ${hy+300} ${hx+62} ${hy+236} C${hx+68} ${hy+170} ${hx+48} ${hy+90} ${hx+34} ${hy+26}Z" fill="url(#jk)" stroke="#0A4A34" stroke-width="2.5" stroke-linejoin="round"/>
   <path d="M${hx-42} ${hy+52} L${hx+36} ${hy+28} l3 18 L${hx-40} ${hy+72}Z" fill="#F4EFE6"/>`+hand(hx-4,hy+8,r-22,true);}
 if(arm==='wave'&&ak>0){ const hx=lerp(470,512,ak), hy=lerp(980,470,ak), r=wave*17;
  front=`<path d="M448 560 C540 610 576 720 566 800 C560 850 500 850 470 800Z" fill="url(#jk)"/>
   <path d="M${hx+58} ${hy+330} C${hx+20} ${hy+380} ${hx-50} ${hy+350} ${hx-46} ${hy+290} L${hx-34+wave*6} ${hy+62} L${hx+34+wave*6} ${hy+58}Z" fill="url(#jk)" stroke="#0A4A34" stroke-width="2.5" stroke-linejoin="round"/>
   <path d="M${hx-37+wave*6} ${hy+80} L${hx+38+wave*6} ${hy+76} l-3 -22 L${hx-34+wave*6} ${hy+58}Z" fill="#F4EFE6"/>`+hand(hx+wave*6,hy+14,r,false);}
 return `<defs>
  <linearGradient id="skin" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FFDCC4"/><stop offset=".6" stop-color="#F6C3A3"/><stop offset="1" stop-color="#E5A583"/></linearGradient>
  <radialGradient id="face" cx=".42" cy=".38" r=".75"><stop offset="0" stop-color="#FFE4D0"/><stop offset=".6" stop-color="#FACBAE"/><stop offset="1" stop-color="#E8A988"/></radialGradient>
  <linearGradient id="hair" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5A3324"/><stop offset=".45" stop-color="#38201A"/><stop offset="1" stop-color="#1E110F"/></linearGradient>
  <linearGradient id="hairb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2A1713"/><stop offset="1" stop-color="#43261C"/></linearGradient>
  <linearGradient id="jk" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#15805A"/><stop offset=".55" stop-color="#0C5A3F"/><stop offset="1" stop-color="#083E2C"/></linearGradient>
  <radialGradient id="iris" cx=".5" cy=".7" r=".7"><stop offset="0" stop-color="#B9753A"/><stop offset=".7" stop-color="#6A3A1D"/><stop offset="1" stop-color="#33180C"/></radialGradient>
  <radialGradient id="gold" cx=".35" cy=".3" r=".8"><stop offset="0" stop-color="#FFF0BE"/><stop offset=".5" stop-color="#E8B64E"/><stop offset="1" stop-color="#9A6A1C"/></radialGradient>
  <radialGradient id="blush"><stop offset="0" stop-color="#F27F7A" stop-opacity=".5"/><stop offset="1" stop-color="#F27F7A" stop-opacity="0"/></radialGradient></defs>
 <g transform="translate(0 ${bob})">
 <g transform="rotate(${tilt} 300 420)">
  <path d="M300 62 C190 58 138 140 142 240 C146 330 108 372 ${112+sw} 470 C${104+sw} 560 ${138+sw*1.4} 640 ${196+sw} 664 C250 640 262 560 300 520 C338 560 350 640 ${404+sw} 664 C${462+sw*1.4} 640 ${496+sw} 560 ${488+sw} 470 C492 372 454 330 458 240 C462 140 410 58 300 62Z" fill="url(#hairb)"/>
 </g>
 <g transform="translate(24 0) scale(.92 1)"><path d="M258 360 L258 452 C258 492 342 492 342 452 L342 360Z" fill="#F0B896"/>
 <path d="M258 400 C280 432 320 432 342 400 L342 380 L258 380Z" fill="#C98464" opacity=".55"/>
 <path d="M206 470 C250 440 350 440 394 470 L420 1000 L180 1000Z" fill="#15181A"/>
 <path d="M246 446 C262 500 338 500 354 446 L372 456 C350 540 250 540 228 456Z" fill="#23282B"/>
 <path d="M250 440 C250 520 282 560 300 562 C318 560 350 520 350 440Z" fill="url(#skin)"/><path d="M258 400 C280 440 320 440 342 400 L342 380 L258 380Z" fill="#C98464" opacity=".5"/>
 <path d="M236 452 C170 474 104 486 78 540 C50 610 40 800 36 1000 L262 1000 C262 840 250 640 236 452Z" fill="url(#jk)"/>
 <path d="M364 452 C430 474 496 486 522 540 C550 610 560 800 564 1000 L338 1000 C338 840 350 640 364 452Z" fill="url(#jk)"/>
 <path d="M236 452 L192 500 L214 556 L196 580 L268 790 C268 660 254 540 236 452Z" fill="#0A4A34"/><path d="M364 452 L408 500 L386 556 L404 580 L332 790 C332 660 346 540 364 452Z" fill="#0A4A34"/>
 <path d="M236 452 L192 500 L214 556 L196 580 L268 790 M364 452 L408 500 L386 556 L404 580 L332 790" fill="none" stroke="#2BA277" stroke-width="2.4" opacity=".6"/>
 <circle cx="424" cy="604" r="17" fill="url(#gold)"/><circle cx="424" cy="604" r="8.5" fill="#FFF8E6"/><text x="424" y="609" font-family="Unbounded" font-weight="800" font-size="12" text-anchor="middle" fill="#2A1A05">B</text>
 <path d="M262 470 Q300 520 338 470" fill="none" stroke="#E8B64E" stroke-width="2.6"/><circle cx="300" cy="497" r="7" fill="url(#gold)"/></g>
 <g transform="rotate(${tilt} 300 420)">
  <circle cx="194" cy="322" r="7" fill="url(#gold)"/><circle cx="406" cy="322" r="7" fill="url(#gold)"/>
  <path d="M194 206 C188 118 240 92 300 92 C360 92 412 118 406 206 C406 262 398 302 374 340 C352 376 322 396 300 396 C278 396 248 376 226 340 C202 302 194 262 194 206Z" fill="url(#face)"/>
  <ellipse cx="232" cy="300" rx="30" ry="22" fill="url(#blush)"/><ellipse cx="368" cy="300" rx="30" ry="22" fill="url(#blush)"/>
  <path d="M312 287 C307 297 294 297 288 290" fill="none" stroke="#CF8767" stroke-width="3.2" stroke-linecap="round"/>
  <path d="M290 268 q4 14 -1 20" stroke="#FFF1E4" stroke-width="5" opacity=".55" fill="none" stroke-linecap="round"/>
  ${eye(246,-1)}${eye(354,1)}${mouth}
  <path d="M286 384 q14 6 28 0" stroke="#D99A7B" stroke-width="2.4" fill="none" stroke-linecap="round" opacity=".7"/>
  <path d="M262 84 C196 78 160 140 164 224 C166 296 140 340 ${134+sw} 412 C${130+sw} 470 ${150+sw} 520 ${176+sw} 548 C${160+sw} 486 178 432 194 388 C214 336 196 288 206 240 C216 196 258 172 290 118 C340 176 392 188 396 244 C400 292 388 336 406 388 C422 432 ${440+sw} 486 ${424+sw} 548 C${450+sw} 520 ${470+sw} 470 ${466+sw} 412 C460 340 434 296 436 224 C440 128 392 62 300 66 C284 68 272 74 262 84Z" fill="url(#hair)"/>
  <path d="M290 118 C262 160 222 180 206 236 M276 104 C236 128 190 160 184 236 M300 108 C346 140 402 160 410 240 M184 300 C180 350 158 390 156 440 M418 300 C422 350 442 390 446 440 M318 92 C370 104 414 140 420 200" fill="none" stroke="#8A5236" stroke-width="3" stroke-linecap="round" opacity=".5"/>
  <path d="M214 130 C240 104 268 96 292 98" stroke="#B97A52" stroke-width="8" stroke-linecap="round" fill="none" opacity=".35"/>
 </g>${front}</g>`;
}
if(typeof window!=='undefined') window.girl=girl;
