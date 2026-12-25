import json,sys,re,numpy as np,soundfile as sf
import tts; from script import S
OPEN={**{c:(.95,.55) for c in "ɑaæʌ"},**{c:(.62,.12) for c in "oɵɔ"},**{c:(.34,0) for c in "uʊw"},**{c:(.42,.95) for c in "iɪyɨj"},**{c:(.6,.8) for c in "eɛə"},**{c:(0,.45) for c in "mbp"},**{c:(.1,.5) for c in "fv"}}
lang=sys.argv[1]; SR=48000; GAP=.32; LEAD=.35; seed=7
np.random.seed(seed)
if lang=="uz": tts.V["uz"]=("kk_KZ-issai-high",2,1.04)
out=[np.zeros(int(LEAD*SR))]; t=LEAD; segs=[];words=[];mouth=[]
for k,txt in S[lang]:
    a,sr,W,P,_=tts.synth(lang,txt); a=a-np.mean(a)
    n=int(len(a)*SR/sr); a=np.interp(np.arange(n)*sr/SR,np.arange(len(a)),a)
    rms=np.sqrt(np.mean(a[np.abs(a)>.02*np.abs(a).max()]**2)); a=a/rms*.1
    # trim leading/trailing silence kept small
    segs.append(dict(id=k,s=round(t,3),e=round(t+n/SR,3)))
    for w,s,e in W: words.append(dict(w=w,s=round(t+s,3),e=round(t+e,3),seg=k))
    for ph,s,e in P:
        if ph in "_ˈˌʲ^$": 
            if e-s>.09: mouth.append((t+s,0,.45))
            continue
        o,w=OPEN.get(ph,(0,.45) if ph in " .,!?:" else (.24,.55)); mouth.append((t+(s+e)/2,o,w))
    out+=[a,np.zeros(int(GAP*SR))]; t+=n/SR+int(GAP*SR)/SR
out.append(np.zeros(int(1.2*SR))); t+=1.2
v=np.concatenate(out); sf.write(f"voice_{lang}.wav",v,SR)
mouth.sort(); T=np.arange(0,len(v)/SR,1/30); mt=np.array([m[0] for m in mouth]); 
mo=np.interp(T,mt,[m[1] for m in mouth]); mw=np.interp(T,mt,[m[2] for m in mouth])
for i,x in enumerate(T):   # closed in pauses between segments
    if not any(s["s"]-.03<=x<=s["e"] for s in segs): mo[i]=0; mw[i]=.7
json.dump(dict(lang=lang,dur=len(v)/SR,segs=segs,words=words,mo=[round(float(x),2) for x in mo],mw=[round(float(x),2) for x in mw]),open(f"web/t_{lang}.json","w"),ensure_ascii=False)
print(lang,round(len(v)/SR,1),[(s["id"],s["s"]) for s in segs])
