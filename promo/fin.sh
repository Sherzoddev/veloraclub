l=$1; v/bin/python mix.py $l sfx_$l.json
I(){ ffmpeg -hide_banner -nostats -i $1 -af ebur128 -f null - 2>&1 | grep -E "^\s+I:" | tail -1 | awk '{print $2}'; }
iv=$(I v_$l.wav); im=$(I m_$l.wav); g=$(python3 -c "print(round($iv-16-($im),2))")
ffmpeg -v error -y -i v_$l.wav -i m_$l.wav -i x_$l.wav -filter_complex "[0]highpass=f=75,equalizer=f=3200:t=q:w=1.2:g=2,pan=stereo|c0=c0|c1=c0[a];[1]volume=${g}dB[b];[2]volume=0dB[c];[a][b][c]amix=inputs=3:duration=first:normalize=0" mixd_$l.wav
i=$(I mixd_$l.wav); G=$(python3 -c "print(round(-14-($i),2))")
rm -f list_$l.txt; for k in 0 1 2 3; do echo "file 'part_${l}_$k.mp4'" >> list_$l.txt; done
ffmpeg -v error -y -f concat -safe 0 -i list_$l.txt -i mixd_$l.wav -map 0:v -map 1:a -c:v libx264 -preset fast -crf 20 -profile:v high -pix_fmt yuv420p -maxrate 8M -bufsize 16M -threads 2 -af "volume=${G}dB,aresample=192000,alimiter=limit=0.80:attack=5:release=50:level=false:latency=true,aresample=48000" -c:a aac -b:a 192k -movflags +faststart -shortest BILLION_$l.mp4
echo "$l voice $iv music $im gain $g mix $i G $G"; ffmpeg -hide_banner -nostats -i BILLION_$l.mp4 -af ebur128=peak=true -f null - 2>&1 | grep -E "^\s+(I|Peak):" | tr '\n' ' '; ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate,duration:format=size -of csv=p=0 BILLION_$l.mp4
