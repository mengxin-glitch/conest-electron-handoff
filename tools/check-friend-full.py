#!/usr/bin/env python3
"""Verify a fresh extraction with Windows UIAutomation and a local model fixture."""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from _friend_check_common import ROOT, FriendCheckConfig, run_friend_check


def build_config(standalone: bool = False) -> FriendCheckConfig:
    if standalone:
        artifact = 'CoNest-0.27.0-standalone-preview.1-win-x64.zip'
        return FriendCheckConfig(
            artifact=artifact,
            archive=ROOT / 'release' / 'standalone-preview.1-dist' / artifact,
            output=ROOT / 'preview' / 'standalone-preview.1',
            driver=ROOT / 'tools' / 'verify-friend-full.ps1',
            package_root='CoNest',
            exe_name='CoNest.exe',
            db_relative=Path('LOCALAPPDATA/CoNest/profile/library/life.sqlite'),
            standalone=True,
        )
    artifact = 'CoNest-0.27.0-friends-test.1-win-x64.zip'
    return FriendCheckConfig(
        artifact=artifact,
        archive=ROOT / 'release' / 'friends-0.27.0-test.1-dist' / artifact,
        output=ROOT / 'preview' / 'friends-full',
        driver=ROOT / 'tools' / 'verify-friend-full.ps1',
        package_root='CoNest-Friends',
        exe_name='共栖朋友测试版.exe',
        db_relative=Path('LOCALAPPDATA/CoNestFriendTest/profile/library/life.sqlite'),
        standalone=False,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--standalone', action='store_true', help='验收共栖独立试用包')
    args = parser.parse_args()
    return run_friend_check(build_config(standalone=args.standalone))


if __name__ == '__main__':
    sys.exit(main())
