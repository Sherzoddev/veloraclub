import re,sys,json,os,numpy as np,onnx,onnxruntime as ort,soundfile as sf
from piper_tts.phonemize_espeak import EspeakPhonemizer
from piper_tts.patch_voice_with_alignment import add_alignment_output
from script import S
ph=EspeakPhonemizer()
V={"ru":("ru_RU-irina-medium",None,1.0),"uz":("kk_KZ-issai-high",5,1.08)}
OV={"ru":{"бильйон":"bʲilʲjˈon","бильйоне":"bʲilʲjˈonʲe","уже":"uʒˈɛ","в":"v","с":"s","к":"k","и":"i","а":"ɑ","вип":"vʲˈip","кью":"kʲjˈu","ар":"ˈɑr","телеграм":"tʲɪlʲɪɡrˈɑm","ботебэ":"bˈotʲɪ","маърифат":"mɑrʲifˈɑt","ангрене":"ɑnɡrʲˈenʲɪ"},
    "uz":{"billion":"bɪljˈon","vip":"vˈɪp","kyu":"kjˈu","ar":"ˈɑr","telegram":"teleɡrˈɑm"}}
VOW="ɑæeɪoɵuʊyəi"
def uz_fix(p):
    p=p.replace("ˈ","").replace("ˌ","").replace("y","ɪ").replace("ʋ","v").replace("ʁ","ʀ").replace("χ","x")
    p=re.sub("æ(?=[qxʀ])|(?<=[qxʀ])æ","ɑ",p)
    for a,b in [("stɑɫ","stoɫ"),("bɑnʊs","bonʊs"),("bɾɑn","bɾon"),("kɑd","kod"),("vɪdeɑ","vɪdeo")]: p=p.replace(a,b)
    if p.startswith("bɑtɪm") or p=="bɑt": p="bot"+p[3:]
    idx=[i for i,c in enumerate(p) if c in VOW]
    if idx: p=p[:idx[-1]]+"ˈ"+p[idx[-1]:]
    return p
def word(lang,w):
    m=re.match(r"^(.*?)([.,!?:]*)$",w); core,pun=m.groups(); k=core.lower()
    if k in OV[lang]: p=OV[lang][k]
    else:
        p="".join("".join(s) for s in ph.phonemize(lang,core)).strip()
        if lang=="uz": p=uz_fix(p)
    return p,pun
_s={}
def sess(lang):
    if lang in _s: return _s[lang]
    n,sid,ls=V[lang]; d=f"voices/vits-piper-{n}"; m=onnx.load(f"{d}/{n}.onnx"); name=add_alignment_output(m)
    s=ort.InferenceSession(m.SerializeToString()); c=json.load(open(f"{d}/{n}.onnx.json")); _s[lang]=(s,c,name); return _s[lang]
def synth(lang,text,sid=None,ls=None,seed=0):
    s,c,name=sess(lang); sid=V[lang][1] if sid is None else sid; ls=ls or V[lang][2]
    toks=[]
    for t in text.split():
        sp,_,sh=t.partition("|"); 
        if not sh: sh=sp
        toks.append((sp.split("_"),sh.replace('~',' ')))
    pm=c["phoneme_id_map"]; ids=list(pm["^"])+list(pm["_"]); own=[-1,-1]
    allp=""
    for ti,(ws,sh) in enumerate(toks):
        for wi,w in enumerate(ws):
            p,pun=word(lang,w)
            if wi==len(ws)-1 and not pun and re.search(r"[.!?,:]$",sh): pun=sh[-1]
            seq=p+pun+" "
            allp+=seq
            for ch in seq:
                if ch not in pm: print("miss",repr(ch),w); continue
                for i in list(pm[ch])+list(pm["_"]): ids.append(i); own.append(ti if ch!=" " and ch not in ".,!?:" else -1)
    ids+=pm["$"]; own.append(-1)
    inp={"input":np.array([ids],np.int64),"input_lengths":np.array([len(ids)],np.int64),"scales":np.array([.6 if lang=="ru" else .5,ls,.7 if lang=="ru" else .6],np.float32)}
    if sid is not None: inp["sid"]=np.array([sid],np.int64)
    o=s.run(None,inp); a=o[0].squeeze(); w=o[[x.name for x in s.get_outputs()].index(name)].squeeze()
    hop=len(a)/w.sum(); t=np.concatenate([[0],np.cumsum(w)])*hop/c["audio"]["sample_rate"]
    W=[]
    for ti,(ws,sh) in enumerate(toks):
        k=[i for i,x in enumerate(own) if x==ti]; W.append((sh,round(float(t[k[0]]),3),round(float(t[k[-1]+1]),3)))
    # vowel openness track for lip sync
    inv={v[0]:k for k,v in pm.items()}
    P=[(inv.get(i,"_"),round(float(t[j]),3),round(float(t[j+1]),3)) for j,i in enumerate(ids)]
    return a,c["audio"]["sample_rate"],W,P,allp
if __name__=="__main__":
    for lang in ("ru","uz"):
        for sid in ([None] if lang=="ru" else [2,3,4,5]):
            tot=0;out=[]
            for n,t in S[lang]:
                a,sr,W,P,p=synth(lang,t,sid); a=a/np.abs(a).max()*.9; out+=[a,np.zeros(int(sr*.25))]; tot+=len(a)/sr
                if sid in(None,5): print(n,round(len(a)/sr,1),p)
            sf.write(f"all_{lang}_{sid}.wav",np.concatenate(out),sr); print("==",lang,sid,round(tot,1))
