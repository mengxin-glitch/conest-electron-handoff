#!/usr/bin/env python3
"""核验最终 ZIP 的解包启动与独立资料，不使用源码验收模式。"""
import argparse
import ctypes as win
import hashlib
import json
import os
import secrets
import sqlite3
import stat
import subprocess
import time
from contextlib import closing
from ctypes import wintypes as types
from pathlib import Path, PurePosixPath
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]


def require(ok, description):
    if not ok:
        raise RuntimeError(description)


def wait(predicate, limit, description):
    deadline = time.monotonic() + limit
    while time.monotonic() < deadline:
        result = predicate()
        if result:
            return result
        time.sleep(0.1)
    raise RuntimeError(description)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive',type=Path)
    args = parser.parse_args()
    archive = args.archive.resolve(strict=True)
    claimed = archive.with_name(archive.name+'.sha256').read_text(encoding='ascii').split()[0]
    with archive.open('rb') as source:
        require(hashlib.file_digest(source,'sha256').hexdigest()==claimed,'ZIP 校验值不符。')
    base = ROOT / 'preview' / 'daily-convergence'
    for parent in (base.parent,base):
        parent.mkdir(exist_ok=True)
        require(parent.is_dir() and parent.resolve(strict=True)==parent,'验收根应为工作区的普通目录。')
    sandbox = base / ('package-' + secrets.token_hex(6))
    sandbox.mkdir()
    target = sandbox / 'release'
    with ZipFile(archive) as bundle:
        for info in bundle.infolist():
            name=info.filename
            parts=PurePosixPath(name).parts
            require(parts and parts[0]=='CoNest' and not {'..','.'}.intersection(parts) and
                    ':' not in name and '\\' not in name and not stat.S_ISLNK(info.external_attr >> 16),'ZIP 成员不符合候选目录结构。')
        bundle.extractall(target)
    app = target / 'CoNest'
    exe = app / 'CoNest.exe'
    edition = json.loads((app/'resources/app/package.json').read_text(encoding='utf-8'))
    profiles = {'conest-daily-candidate': 'CoNestDailyCandidate', 'conest-core-initial': 'CoNestCoreInitial'}
    require(edition['name'] in profiles,'包内名称有误。')
    environment = {key:value for key,value in os.environ.items() if key.upper() not in {
        'ELECTRON_RUN_AS_NODE','NODE_OPTIONS','NODE_PATH','COHABIT_DATA_DIR','CONEST_REVIEW_VERIFY','CONEST_DAILY_VERIFY','CONEST_CORE_VERIFY',
        'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY',
    }}
    for key,folder in [('APPDATA','roaming'),('LOCALAPPDATA','local'),('TEMP','tmp'),('TMP','tmp')]:
        directory=sandbox / folder
        directory.mkdir(exist_ok=True)
        environment[key]=str(directory)
    profile = sandbox / 'local' / profiles[edition['name']] / 'profile'
    library = profile / 'library' / 'life.sqlite'
    user = win.windll.user32
    enum = win.WINFUNCTYPE(types.BOOL,types.HWND,types.LPARAM)

    def main_window(pid):
        found=[]
        @enum
        def visit(hwnd,_):
            owner=types.DWORD()
            user.GetWindowThreadProcessId(hwnd,win.byref(owner))
            if owner.value==pid and user.IsWindowVisible(hwnd):
                kind=win.create_unicode_buffer(200)
                user.GetClassNameW(hwnd,kind,200)
                if kind.value.startswith('Chrome_WidgetWin_'):
                    found.append(hwnd)
            return True
        user.EnumWindows(visit,0)
        return found[0] if found else None

    with (sandbox/'package.log').open('xb') as output:
        proc=subprocess.Popen([str(exe)], cwd=app, env=environment, stdin=subprocess.DEVNULL, stdout=output, stderr=output)
        try:
            def loaded():
                require(proc.poll() is None,'候选进程在显示主窗口前已退出。')
                return library.is_file() and main_window(proc.pid)
            hwnd=wait(loaded,30,'等待解包后的合流主窗口超时。')
            with closing(sqlite3.connect(library.as_uri()+'?mode=ro',uri=True)) as database:
                require(database.execute('SELECT count(*) FROM roles').fetchone()[0]==3,'未初始化内置家庭。')
                require(database.execute('SELECT count(*) FROM model_requests').fetchone()[0]==0,'启动发生额外模型请求。')
                require(database.execute('SELECT count(*) FROM accounts').fetchone()[0]==0,'启动了外部账号。')
            user.PostMessageW(types.HWND(hwnd),0x10,0,0)
            require(proc.wait(timeout=12)==0,'候选窗口正常关闭失败。')
        finally:
            if proc.poll() is None:
                subprocess.run(['taskkill','/PID',str(proc.pid),'/T','/F'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=10)
                proc.wait(timeout=5)
    require(not (sandbox/'roaming'/'CohabitStudio').exists(),'启动意外使用旧日用资料名。')
    result={'ok':True,'archive':archive.name,'sha256':claimed,'freshProfile':profile.relative_to(sandbox).as_posix(),
            'modelRequestsAtBoot':0,'accountsAtBoot':0,'checks':['ZIP 指纹','解包后原生窗口','独立试用资料','正常退出']}
    report=sandbox/'成品启动核对.json'
    report.write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(str(report))


if __name__ == '__main__':
    main()
