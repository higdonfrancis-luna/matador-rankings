"""Line the voice clips up with the recording and write the finished video.

Run after record.js:  python3 finish.py
Writes work/matador-rankings-walkthrough.mp4 and work/walkthrough-poster.jpg.
Watch the video, then copy both into ../media/ to replace the published ones.

The recording starts a little ahead of or behind the script's own clock, by a
different amount each run. That offset is measured from the two moments the
whole screen changes: the title card fading out and the end card fading in.
"""
import array, json, math, re, subprocess, wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORK = HERE / 'work'
RUN = WORK / 'run'
CLIPS = HERE / 'clips'
RATE = 24000
TARGET = -20.0        # loudness of each clip in LUFS; leaves headroom, and the final mix brings it up
AUDIO = ('acompressor=threshold=-24dB:ratio=3:attack=5:release=150:makeup=2,'
         'loudnorm=I=-14:TP=-2:LRA=9,aresample=48000,pan=stereo|c0=c0|c1=c0')
VIDEO = WORK / 'matador-rankings-walkthrough.mp4'
POSTER = WORK / 'walkthrough-poster.jpg'


def ffmpeg(*args):
    return subprocess.run(['ffmpeg', '-hide_banner', '-nostats', *args],
                          capture_output=True, text=True, check=True).stderr


def brightness(video, a, b):
    """(time, average brightness) of each frame between a and b seconds."""
    err = ffmpeg('-i', str(video), '-vf', f"select='between(t,{a},{b})',signalstats,"
                 'metadata=print:key=lavfi.signalstats.YAVG', '-an', '-f', 'null', '-')
    return list(zip([float(x) for x in re.findall(r'pts_time:([\d.]+)', err)],
                    [float(x) for x in re.findall(r'YAVG=([\d.]+)', err)]))


def lufs(wav):
    err = ffmpeg('-i', str(wav), '-af', 'ebur128=framelog=quiet', '-f', 'null', '-')
    return float(re.findall(r'I:\s+(-?[\d.]+) LUFS', err)[-1])


def main():
    log = json.load(open(RUN / 'log.json'))
    rec = next(RUN.glob('page@*.webm'))
    marks = log['marks']

    # Look on both sides of each logged moment, since the recording can run ahead of or behind the script's clock.
    f = brightness(rec, marks['titleFade'] - 1.5, marks['titleFade'] + 1.5)
    title_off = marks['titleFade'] - next(t for t, y in f if y > f[0][1] + 2)
    e = brightness(rec, marks['endCard'] - 1.5, marks['endCard'] + 1.5)
    end_off = marks['endCard'] - next(t for t, y in e if y < e[0][1] - 2)
    offset = round((title_off + end_off) / 2, 3)
    print(f'recording offset {offset:+.3f}s (title card {title_off:+.3f}s, end card {end_off:+.3f}s)')

    # Each clip goes where the script started it, at the same loudness as the others.
    length = log['total'] - log['trim']            # seconds of recording kept, from the title card on
    track = [0.0] * int(math.ceil(length * RATE))
    for c in log['log']:
        wav = CLIPS / (c['id'] + '.wav')
        with wave.open(str(wav)) as w:
            a = array.array('h'); a.frombytes(w.readframes(w.getnframes()))
        g = 10 ** ((TARGET - lufs(wav)) / 20)
        i0 = int(round((c['at'] - log['trim']) * RATE))
        for k, x in enumerate(a):
            track[i0 + k] += x * g
    voice = WORK / 'voice.wav'
    with wave.open(str(voice), 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
        w.writeframes(array.array('h', (max(-32767, min(32767, int(round(x)))) for x in track)).tobytes())

    start = round(log['trim'] - offset, 3)
    rec_len = float(subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0',
                                    str(rec)], capture_output=True, text=True, check=True).stdout)
    keep = round(min(round(length, 3), rec_len - start), 3)
    ffmpeg('-loglevel', 'error', '-y', '-ss', str(start), '-i', str(rec), '-i', str(voice),
           '-map', '0:v', '-map', '1:a', '-t', str(keep),
           '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-pix_fmt', 'yuv420p',
           '-af', AUDIO, '-c:a', 'aac', '-b:a', '192k', '-aac_is', '0', '-aac_pns', '0',
           '-movflags', '+faststart', str(VIDEO))
    ffmpeg('-loglevel', 'error', '-y', '-ss', '1.5', '-i', str(VIDEO), '-frames:v', '1', '-q:v', '3', str(POSTER))
    err = ffmpeg('-i', str(VIDEO), '-map', '0:a', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-')
    loud = re.findall(r'I:\s+(-?[\d.]+) LUFS', err)[-1]
    peak = re.findall(r'Peak:\s+(-?[\d.]+) dBFS', err)[-1]
    print(f'wrote {VIDEO.relative_to(HERE)} ({keep:.1f}s, loudness {loud} LUFS, peak {peak} dBTP) '
          f'and {POSTER.relative_to(HERE)}')


if __name__ == '__main__':
    main()
