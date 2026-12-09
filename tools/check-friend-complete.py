#!/usr/bin/env python3
"""Verify a fresh extraction with Windows UIAutomation and a local model fixture."""
from __future__ import annotations

import sys
from pathlib import Path

from _friend_check_common import ROOT, FriendCheckConfig, run_friend_check

ARTIFACT = 'CoNest-0.27.0-friends-complete-win-x64.internal.zip'


def build_config() -> FriendCheckConfig:
    return FriendCheckConfig(
        artifact=ARTIFACT,
        archive=ROOT / 'preview' / 'friends-complete-stage' / 'candidates' / 'recall-02' / 'zip' / ARTIFACT,
        output=ROOT / 'preview' / 'friends-complete-stage' / 'acceptance',
        driver=ROOT / 'tools' / 'verify-friend-complete.ps1',
        package_root='CoNest-Friends-Complete',
        exe_name='共栖全装候选.exe',
        db_relative=Path('LOCALAPPDATA/CoNestFriendTest/profile/library/life.sqlite'),
        standalone=False,
    )


def main() -> int:
    return run_friend_check(build_config())


if __name__ == '__main__':
    sys.exit(main())
