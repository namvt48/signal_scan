"""Recover only complete, successful top-level instruction groups before truncation."""
import re

_PROGRAM = r'([1-9A-HJ-NP-Za-km-z]{32,44})'
_INVOKE = re.compile(rf'Program {_PROGRAM} invoke \[([1-9][0-9]*)\]')
_SUCCESS = re.compile(rf'Program {_PROGRAM} success')


def completed_prefix(msg, meta, *, committed_children=False):
    """Match runtime frames in order. A successful transaction commits every outer instruction;
    reserve callers may also use its already closed direct children when later logs truncate.
    """
    children = {g['index']: g['instructions'] for g in meta.get('innerInstructions') or ()
                if isinstance(g, dict) and type(g.get('index')) is int and isinstance(g.get('instructions'), list)}
    instructions = msg.get('instructions') or ()
    stack, group = [], []
    outer, pos, closed = 0, 0, 0
    for line in meta.get('logMessages') or ():
        if line == 'Log truncated':
            if committed_children and meta.get('err', True) is None and stack and closed:
                yield group[:closed]
            return
        if not isinstance(line, str) or ' failed:' in line:
            return
        if call := _INVOKE.fullmatch(line):
            program, depth = call[1], int(call[2])
            if depth != len(stack) + 1 or outer >= len(instructions):
                return
            if depth == 1:
                group = [(1, instructions[outer])]
                for ix in children.get(outer, ()):
                    if not isinstance(ix, dict):
                        return
                    group.append((ix.get('stackHeight'), ix))
                pos = closed = 0
            if (pos >= len(group) or depth != group[pos][0] or not isinstance(group[pos][1], dict)
                    or program != group[pos][1].get('programId')):
                return
            pos += 1
            stack.append(program)
        elif done := _SUCCESS.fullmatch(line):
            if pos < len(group) and (type(group[pos][0]) is not int or group[pos][0] > len(stack)):
                return  # A recorded descendant never appeared in this frame's runtime log.
            if not stack or stack.pop() != done[1]:
                return
            if len(stack) == 1:
                closed = pos  # A grandchild success alone cannot establish its parent's commit.
            if not stack:
                if pos != len(group):
                    return
                yield group
                outer += 1
