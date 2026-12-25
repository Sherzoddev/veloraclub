import cv2,json,numpy as np
from multiprocessing import Pool
def f(i):
    a=cv2.imread(f"web/lady/{i:03d}.webp",-1)[...,3]>128; ys=np.where(a[:, 200:967].sum(1)>12)[0]; y=int(ys[0]); band=a[y+30:y+150]; xs=np.where(band.any(0))[0]
    c=np.average(np.arange(a.shape[1]),weights=band.sum(0)+1e-6); return [y/1500,float(c)/1167]
if __name__=="__main__":
    with Pool(4) as p: H=np.array(p.map(f,range(539)))
    k=np.ones(9)/9; S=np.stack([np.convolve(np.pad(H[:,j],4,'edge'),k,'valid') for j in(0,1)],1); json.dump(S.round(4).tolist(),open("web/heads.json","w")); print(S[::40].round(3).tolist())
