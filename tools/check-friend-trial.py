"""Read-only second opinion for a completed synthetic friend-trial window run."""

import hashlib
import json
import re
import sqlite3
import stat
import sys
import tempfile
from contextlib import closing
from pathlib import Path

STATEMENT = '试玩示例 · 虚构资料：周日一起散步时带上蓝色保温杯。'
FIRST_LETTER = '从窗边的纸鲸鱼写一段故事。'
NEXT_LETTER = '接着上次写一稿。'


class CheckError(Exception):
    pass


def require(condition, step):
    if not condition:
        raise CheckError(step)


def ordinary(target, directory=False):
    info = target.lstat()
    require(not stat.S_ISLNK(info.st_mode) and not (
        getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)
    ), 'fixture_path')
    require(stat.S_ISDIR(info.st_mode) if directory else (
        stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    ), 'fixture_path')


def fixture_path(raw):
    root = Path(raw)
    require(root.is_absolute() and root.parent == Path(tempfile.gettempdir()).resolve(), 'fixture_path')
    require(re.fullmatch(r'cohabit-friend-trial-test-[a-zA-Z0-9]{6}', root.name), 'fixture_path')
    profile = root / 'CoNestFriendTrial' / 'profile'
    lib = profile / 'library'
    for folder in (root, profile.parent, profile, lib):
        ordinary(folder, directory=True)
    for file in (root / 'window-fresh.json', root / 'window-reopen.json',
                 profile / 'friend-trial-profile.json', lib / 'life.sqlite'):
        ordinary(file)
    return root, profile, lib


def check(raw):
    root, profile, lib = fixture_path(raw)
    fresh = json.loads((root / 'window-fresh.json').read_text(encoding='utf-8'))
    reopen = json.loads((root / 'window-reopen.json').read_text(encoding='utf-8'))
    outer = json.loads((profile / 'friend-trial-profile.json').read_text(encoding='utf-8'))
    require(fresh['ok'] and reopen['ok'] and fresh['checks']['initialDatabaseEmpty'], 'window_evidence')
    require(fresh['counts'] == reopen['counts'], 'same_record_counts')
    wal = lib / 'life.sqlite-wal'
    if wal.exists():
        ordinary(wal)
        require(wal.stat().st_size == 0, 'checkpoint_required')
    file_uri = (lib / 'life.sqlite').as_uri() + '?mode=ro&immutable=1'
    with closing(sqlite3.connect(file_uri, uri=True)) as db:
        db.row_factory = sqlite3.Row
        def one(sql, args=()):
            return db.execute(sql, args).fetchone()
        def scalar(sql, args=()):
            return one(sql, args)[0]
        require(scalar('PRAGMA user_version') == 12, 'schema_version')
        require(scalar('PRAGMA integrity_check') == 'ok', 'sqlite_integrity')
        source = json.loads(scalar("SELECT value FROM settings WHERE key='friendTrial.profile.v1'"))
        require(source['instanceId'] == outer['instanceId'], 'instance_marker')
        require(source['libraryId'] == json.loads(scalar("SELECT value FROM settings WHERE key='p1b.libraryIdentity'")), 'library_marker')
        require(scalar('SELECT count(*) FROM roles') == 1 and source['roleId'] == scalar('SELECT id FROM roles'), 'sole_trial_role')
        scope = one('SELECT * FROM conversations WHERE channel=? AND room=? AND audience_verified=1', ('desktop', 'desktop'))
        require(scope and scope['id'] == source['conversationId'] and scope['role_id'] == source['roleId'], 'bound_desktop_scope')
        require(scalar('SELECT count(*) FROM conversations') == 1, 'bound_desktop_scope')
        require(scalar('SELECT count(*) FROM withdrawal_state') == 1, 'managed_withdrawals')
        require(scalar('SELECT count(*) FROM accounts') == 0 and scalar("SELECT count(*) FROM settings WHERE key LIKE 'secret:%'") == 0, 'no_accounts_or_secrets')
        require(scalar("SELECT count(*) FROM model_requests WHERE endpoint NOT LIKE 'https://friend-trial.invalid/%' OR credential_ref IS NOT NULL") == 0, 'local_model_label_only')
        role_id, conversation_id = source['roleId'], source['conversationId']
        user_inputs = db.execute("""
            SELECT m.content FROM messages m JOIN runtime_tasks t ON t.input_id=m.id
            JOIN task_messages tm ON tm.task_id=t.id AND tm.message_id=m.id AND tm.phase='input'
            WHERE m.role_id=? AND t.role_id=? AND t.conversation_id=? AND m.room='desktop' AND m.source='desktop'
              AND t.source='desktop' AND m.speaker='user' AND m.external_id IS NULL AND t.state='completed'
              AND json_extract(t.input_json,'$.coreTurn.conversationId')=?
              AND json_extract(t.input_json,'$.text')=m.content
            """, (role_id, role_id, conversation_id, conversation_id)).fetchall()
        texts = [item['content'] for item in user_inputs]
        require(len(texts) == fresh['counts']['users'] == 5, 'real_user_messages')
        require(all(texts.count(letter) == 1 for letter in (FIRST_LETTER, NEXT_LETTER, STATEMENT)), 'real_user_messages')
        memory = one("""
            SELECT mv.number, mv.content, origin.content AS original, s.id, s.status
            FROM memories m JOIN memory_heads h ON h.memory_id=m.id
            JOIN memory_versions mv ON mv.id=h.version_id AND mv.memory_id=m.id
            JOIN messages origin ON origin.id=m.source_id AND origin.role_id=m.role_id AND origin.speaker='user'
            JOIN content_sources s ON s.ref_id=origin.id AND s.role_id=m.role_id AND s.kind='message'
            WHERE m.role_id=? AND m.room='desktop' AND m.status='active' AND s.conversation_id=?
              AND json_extract(mv.source_ids_json,'$[0].id')=s.id
            """, (role_id, conversation_id))
        require(memory and memory['number'] == 1 and memory['content'] == memory['original'] == STATEMENT and memory['status'] == 'active', 'versioned_guest_source')
        require(scalar('SELECT count(*) FROM memories') == 1, 'no_automatic_memory')
        story = one("SELECT json_extract(value,'$.draftCount') drafts, json_extract(value,'$.allowMemory') memory FROM settings WHERE key LIKE 'story.work.v1:%'")
        require(story and story['drafts'] == 2 and story['memory'] == 0, 'story_work_mode')
        drafts = db.execute("""
            SELECT json_extract(p.value,'$.draft.number') number, m.content
            FROM settings p JOIN runtime_tasks t ON t.id=json_extract(p.value,'$.taskId') AND t.state='completed'
            JOIN messages m ON m.id=json_extract(p.value,'$.draft.messageId') AND m.role_id=t.role_id
            JOIN task_messages tm ON tm.task_id=t.id AND tm.message_id=m.id AND tm.phase='output'
            WHERE p.key LIKE 'story.turn.v1:%' AND t.role_id=? AND t.conversation_id=?
              AND m.speaker='assistant' AND m.source='story-draft' AND m.room='desktop' ORDER BY number
            """, (role_id, conversation_id)).fetchall()
        require([item['number'] for item in drafts] == [1, 2], 'two_story_receipts')
        digest = hashlib.sha256(drafts[1]['content'].encode('utf-8')).hexdigest()
        require(digest == fresh['draftSha256'] == reopen['draftSha256'], 'matching_second_draft')
    return {'ok': True, 'schemaVersion': 12, 'checks': {'managedWithdrawals': True, 'boundDesktopOnly': True,
            'validGuestSource': True, 'twoStoryReceipts': True, 'noAccountsOrSecrets': True},
            'userInputs': len(texts), 'memories': 1, 'drafts': len(drafts), 'draftSha256': digest}


def main():
    try:
        require(len(sys.argv) == 2, 'fixture_argument')
        print(json.dumps(check(sys.argv[1]), separators=(',', ':')))
        return 0
    except CheckError as exc:
        print(json.dumps({'ok': False, 'check': str(exc)}))
        return 1
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
        print(json.dumps({'ok': False, 'check': 'fixture_unreadable'}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
