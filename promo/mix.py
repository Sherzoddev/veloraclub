import json,sys,numpy as np,soundfile as sf,re
lang=sys.argv[1];SR=48000;T=json.load(open(f"web/t_{lang}.json"));N=int(T["dur"]*SR);rng=np.random.default_rng(4)
f=lambda m:440*2**((m-69)/12)
def env(n,a,d): t=np.arange(n)/SR; return np.minimum(1,t/a)*np.exp(-t/d)
mus=np.zeros((N+SR*4,2)); bpm=92; b=60/bpm
def add(x,t,g=1,pan=0):
    i=int(t*SR)
    if i>=len(mus): return
    x=x[:len(mus)-i]; mus[i:i+len(x),0]+=x*g*(1-pan*.5); mus[i:i+len(x),1]+=x*g*(1+pan*.5)
def ep(m,d): n=int(d*SR);t=np.arange(n)/SR; return (np.sin(2*np.pi*f(m)*t+1.1*np.exp(-t*5)*np.sin(2*np.pi*2*f(m)*t))+.25*np.sin(2*np.pi*2*f(m)*t))*env(n,.012,.9)
ch=[(45,[57,60,64,67,71]),(41,[57,60,64,65,72]),(48,[55,60,64,67,71]),(43,[55,59,62,67,69])]
k_n=int(.28*SR);tt=np.arange(k_n)/SR;kick=np.sin(2*np.pi*(48*tt+9*(1-np.exp(-tt*32))))*np.exp(-tt*13)
h_n=int(.06*SR);hat=np.diff(rng.normal(0,1,h_n+1))*np.exp(-np.arange(h_n)/SR*75)
s_n=int(.16*SR);sn=np.convolve(rng.normal(0,1,s_n),np.ones(3)/3,'same')*np.exp(-np.arange(s_n)/SR*26)
bar=4*b;t=0;i=0
while t<T["dur"]:
    r,c=ch[i%4]
    for hit,g in((0,1),(1.5*b,.6),(2.75*b,.45)):
        for j,m in enumerate(c): add(ep(m,2.2),t+hit+j*.012,.085*g,(j-2)*.25)
    for q,g in((0,1),(1.5,.7),(2.5,.8)):
        n=int(.6*SR);x=np.arange(n)/SR; add(np.tanh(1.6*np.sin(2*np.pi*f(r-12+12*(q==2.5))*x))*env(n,.008,.35),t+q*b,.2*g)
    for q in(0,2,2.5): add(kick,t+q*b,.5)
    for q in(1,3): add(sn,t+q*b,.13)
    for q in np.arange(0,4,.5): add(hat,t+(q+(.06 if q%1 else 0))*b,.035 if q%1 else .02,.3)
    if i%2: 
        for q,m in((3,76),(3.5,79)): add(ep(m,1.2),t+q*b,.06,.4)
    t+=bar;i+=1
mus=mus[:N]; fade=np.ones(N);n=int(1.4*SR);fade[-n:]=np.linspace(1,0,n);fade[:int(.2*SR)]=np.linspace(0,1,int(.2*SR));mus*=fade[:,None]
fx=np.zeros(N)
def put(x,t,g):
    i=max(0,int(t*SR));x=x[:N-i];fx[i:i+len(x)]+=x*g
def blip(f0,f1,d,dec): n=int(d*SR);t=np.arange(n)/SR;fr=np.linspace(f0,f1,n);return np.sin(2*np.pi*np.cumsum(fr)/SR)*np.exp(-t*dec)*np.minimum(1,t/.002)
ball=sum(blip(q,q*.98,.12,z)*g for q,z,g in((2350,60,1),(3720,85,.7),(5200,120,.4)))
S=json.load(open(sys.argv[2]))["sfx"]
for tm,k in S:
    if k=="pop": put(blip(520,880,.09,38),tm,.10)
    if k=="tap": put(blip(1500,900,.03,120),tm,.16)
    if k=="ball": put(ball,tm,.10);put(ball,tm+.09,.05)
    if k=="win":
        for j,m in enumerate((72,76,79,84)): put(ep(m,.8),tm+j*.07,.10)
v,_=sf.read(f"voice_{lang}.wav"); v=v[:N]; v=np.pad(v,(0,N-len(v)))
sf.write(f"m_{lang}.wav",mus,SR);sf.write(f"v_{lang}.wav",v,SR);sf.write(f"x_{lang}.wav",np.stack([fx,fx],1),SR)
