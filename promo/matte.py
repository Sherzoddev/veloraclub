import sys,numpy as np,cv2,onnxruntime as ort
im=cv2.imread(sys.argv[1]);h,w=im.shape[:2];print(w,h)
S=1024;S0=ort.InferenceSession(sys.argv[2]);bi='biref' in sys.argv[2]
def run(img):
    x=cv2.cvtColor(cv2.resize(img,(S,S),interpolation=cv2.INTER_CUBIC),cv2.COLOR_BGR2RGB).astype(np.float32)/255
    x=(x-[.485,.456,.406])/[.229,.224,.225] if bi else x-.5
    o=S0.run(None,{S0.get_inputs()[0].name:x.transpose(2,0,1)[None].astype(np.float32)})[0].squeeze()
    if bi:o=1/(1+np.exp(-o))
    else:o=(o-o.min())/(o.max()-o.min())
    return cv2.resize(o,(img.shape[1],img.shape[0]),interpolation=cv2.INTER_LINEAR)
k=4;up=cv2.resize(im,None,fx=k,fy=k,interpolation=cv2.INTER_LANCZOS4)
a=run(up)
# second pass on the upper body for finer hair, blended in
y1=int(h*k*.47);x0,x1=int(w*k*.18),int(w*k*.70);b=run(up[:y1,x0:x1]);m=np.zeros_like(a);m[:y1-120,x0:x1]=1;m=cv2.GaussianBlur(m,(0,0),30);c=a.copy();c[:y1,x0:x1]=b;a=a*(1-m)+c*m
up=np.clip(up+0.6*(up.astype(np.float32)-cv2.GaussianBlur(up,(0,0),3.2)),0,255)
# remove the studio colour from semi-transparent pixels
bg=cv2.GaussianBlur(cv2.inpaint(cv2.resize(im,None,fx=.5,fy=.5),(cv2.resize(cv2.dilate((a>.03).astype(np.uint8),np.ones((41,41))),(w//2,h//2),interpolation=cv2.INTER_NEAREST)),5,cv2.INPAINT_TELEA),(0,0),4);bg=cv2.resize(bg,(w*k,h*k)).astype(np.float32)
al=np.clip((a-.06)/.88,0,1)[...,None];fg=np.clip((up-(1-al)*bg)/np.maximum(al,.12),0,255)
fg=np.where(al>.97,up,fg)
out=np.dstack([fg,al[...,0]*255]).astype(np.uint8);ys,xs=np.where(al[...,0]>.2);out=out[max(0,ys.min()-20):ys.max()+20,xs.min()-20:xs.max()+20]
cv2.imwrite(sys.argv[3],out);print(out.shape)
g=np.full(out.shape[:2]+(3,),(38,60,20),np.float32);A=out[...,3:]/255;pv=out[...,:3]*A+g*(1-A);cv2.imwrite(sys.argv[3]+'.pv.jpg',np.hstack([cv2.resize(pv,None,fx=.42,fy=.42,interpolation=cv2.INTER_AREA),pv[:int(pv.shape[0]*.42),:]]) if 0 else pv)
