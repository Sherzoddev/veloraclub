import cv2,numpy as np,sys,subprocess
from multiprocessing import Pool
X0,W,H=1050,1680,2160; OH=1500; OW=round(W*OH/H)
def one(a):
    s,n=a; p=subprocess.Popen(["ffmpeg","-v","error","-threads","1","-ss",f"{s/25:.3f}","-i","src/lady.mp4","-frames:v",str(n),"-vf",f"crop={W}:{H}:{X0}:0","-f","rawvideo","-pix_fmt","bgr24","-"],stdout=subprocess.PIPE)
    k=0
    while k<n:
        b=p.stdout.read(W*H*3)
        if len(b)<W*H*3: break
        f=np.frombuffer(b,np.uint8).reshape(H,W,3).astype(np.float32); B,G,R=f[...,0],f[...,1],f[...,2]
        d=G-np.maximum(R,B); a=1-np.clip((d-10)/28,0,1)
        G2=np.minimum(G,np.maximum(R,B)*.98+2)
        # drop specks: keep the biggest blob
        m=(a>.5).astype(np.uint8); c,l,st,_=cv2.connectedComponentsWithStats(cv2.resize(m,(W//4,H//4),interpolation=cv2.INTER_NEAREST))
        big=1+np.argmax(st[1:,4]); keep=cv2.dilate((l==big).astype(np.uint8),np.ones((5,5))); keep=cv2.resize(keep,(W,H),interpolation=cv2.INTER_NEAREST); a=a*keep
        # fill pinholes inside the body
        er=cv2.morphologyEx((a>.5).astype(np.uint8),cv2.MORPH_CLOSE,np.ones((9,9))); inner=cv2.erode(er,np.ones((9,9))); a=np.maximum(a,inner)
        a=cv2.GaussianBlur(a,(0,0),1.3); a=np.clip((a-.32)/.62,0,1)
        rgb=np.dstack([B*.97,G2*.96,R*.98]); pm=cv2.resize(rgb*a[...,None],(OW,OH),interpolation=cv2.INTER_AREA); al=cv2.resize(a,(OW,OH),interpolation=cv2.INTER_AREA)
        o=np.dstack([pm/np.maximum(al,1e-3)[...,None],al*255]); cv2.imwrite(f"web/lady/{s+k:03d}.webp",np.clip(o,0,255).astype(np.uint8),[cv2.IMWRITE_WEBP_QUALITY,90]); k+=1
    return s,k
if __name__=="__main__":
    J=[(s,34) for s in range(0,540,34)]
    if len(sys.argv)>1: J=[(int(x),1) for x in sys.argv[1:]]
    cv2.setNumThreads(1)
    with Pool(4) as p: print(sum(k for _,k in p.map(one,J,chunksize=1)))
