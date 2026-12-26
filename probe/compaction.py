"""A hook of the person's own before a compaction: what started it, and the last made-up note that stands in the conversation file at that moment."""
import json
import pathlib
import re
import sys

event = json.loads(sys.stdin.buffer.read())
file = pathlib.Path(event['transcript_path'])
lines = file.read_text(encoding='utf-8').splitlines() if file.exists() else []
last, same = 0, 0
for line in lines:
    record = json.loads(line)
    if record.get('type') == 'user':
        said = re.findall(r'Synthetic note (\d+):', json.dumps(record.get('message')))
        last = int(said[-1]) if said else last
        same += record.get('promptId') == event.get('prompt_id')
with open(sys.argv[1], 'a', encoding='utf-8') as out:
    out.write(f'{event.get("trigger")}: {len(lines) if file.exists() else "no"} lines, last note {last}, {same} with its id\n')
