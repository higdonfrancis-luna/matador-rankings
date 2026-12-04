"""Make the voiceover clips, one per line of narration.json.

    python3 voice.py all          remake every clip
    python3 voice.py add2,end     remake only these clips
    python3 voice.py              remake nothing, only re-measure the clips

Each line is read aloud by OpenAI text-to-speech and saved as clips/<id>.wav.
It is then transcribed back with Whisper, so a dropped or misread word shows
up as DIFF. Last, every clip's length and the silence before and after its
speech go into clips/clips.json, which record.js uses to time the recording.

Needs OpenAI API access: set OPENAI_API_KEY, or run where a proxy adds the key.
The narration never names the client, so the name is not sent to the service.
"""
import array, json, math, os, re, subprocess, sys, tempfile, wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
CLIPS = HERE / 'clips'
RATE = 24000                       # the speech API returns 24 kHz, 16-bit, mono PCM
VOICE = 'coral'
STYLE = ('Voice: warm, clear and friendly, like a colleague giving a quick screen-share walkthrough. '
         'Pace: natural and unhurried, with short pauses at commas. Tone: plain and conversational, not salesy. '
         'Read the text exactly as written.')
AUTH = ['-H', 'Authorization: Bearer ' + os.environ['OPENAI_API_KEY']] if os.environ.get('OPENAI_API_KEY') else []


def make_clip(step, out_dir=CLIPS):
    """Speak one line into out_dir/<id>.wav. Returns (made, what Whisper heard or the error)."""
    body = json.dumps({'model': 'gpt-4o-mini-tts', 'voice': VOICE, 'input': step['text'],
                       'instructions': STYLE, 'response_format': 'pcm'})
    with tempfile.NamedTemporaryFile(suffix='.pcm') as pcm:
        code = subprocess.run(['curl', '-sS', '-o', pcm.name, '-w', '%{http_code}', *AUTH,
                               'https://api.openai.com/v1/audio/speech',
                               '-H', 'Content-Type: application/json', '--data-binary', '@-'],
                              input=body.encode(), capture_output=True).stdout.decode()
        data = open(pcm.name, 'rb').read()
    if code != '200':
        return False, 'HTTP ' + code + ' ' + data[:300].decode(errors='replace')
    wav = Path(out_dir) / (step['id'] + '.wav')
    with wave.open(str(wav), 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE); w.writeframes(data)
    heard = subprocess.run(['curl', '-sS', *AUTH, 'https://api.openai.com/v1/audio/transcriptions',
                            '-F', 'file=@' + str(wav), '--form-string', 'model=whisper-1',
                            '--form-string', 'response_format=text'],
                           capture_output=True).stdout.decode().strip()
    return True, heard


def measure(wav):
    """A clip's length, and the silence before and after its speech, in seconds."""
    with wave.open(str(wav)) as w:
        a = array.array('h'); a.frombytes(w.readframes(w.getnframes()))
    win = RATE // 100              # 10 ms windows
    rms = [math.sqrt(sum(x * x for x in a[i:i + win]) / win) for i in range(0, len(a) - win, win)]
    on = [i for i, r in enumerate(rms) if r > 400]
    return round(len(a) / RATE, 3), round(on[0] * 0.01, 2), round((len(rms) - 1 - on[-1]) * 0.01, 2)


def main():
    steps = json.load(open(HERE / 'narration.json'))
    arg = sys.argv[1] if len(sys.argv) > 1 else ''
    wanted = {s['id'] for s in steps} if arg == 'all' else set(filter(None, arg.split(',')))
    unknown = wanted - {s['id'] for s in steps}
    if unknown:
        sys.exit('Not in narration.json: ' + ', '.join(sorted(unknown)))
    todo = [s for s in steps if s['id'] in wanted]
    with ThreadPoolExecutor(6) as ex:
        made = dict(zip([s['id'] for s in todo], ex.map(make_clip, todo)))

    path = CLIPS / 'clips.json'
    old = json.load(open(path)) if path.exists() else {}
    norm = lambda t: re.sub(r'[^a-z0-9 ]', '', t.lower().replace('-', ' ')).split()
    clips = {}
    for s in steps:
        i = s['id']
        ok, heard = made.get(i, (False, ''))
        if not (CLIPS / (i + '.wav')).exists():
            print(f'{i:10s} has no clip yet. {heard or "Make it: python3 voice.py " + i}')
            continue
        dur, lead, trail = measure(CLIPS / (i + '.wav'))
        text = s['text'] if ok else old.get(i, s)['text']
        clips[i] = {'id': i, 'text': text, 'dur': dur, 'lead': lead, 'trail': trail}
        if ok:
            print(f'{i:10s} {dur:5.2f}s ' + ('OK' if norm(heard) == norm(s['text']) else 'DIFF, heard: ' + heard))
        elif heard:
            print(f'{i:10s} failed, kept the old clip. {heard}')
        if text != s['text']:
            print(f'{i:10s} was made from older words. Remake it: python3 voice.py {i}')
    json.dump(clips, open(path, 'w'), indent=1)
    print('total speech', round(sum(c['dur'] for c in clips.values()), 1), 's')


if __name__ == '__main__':
    main()
