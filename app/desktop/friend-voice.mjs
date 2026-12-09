import {spawn} from 'node:child_process';
import path from 'node:path';

export const FRIEND_VOICE_MAX_TEXT = 300;
const MAX_RESPONSE_BYTES = 12_000;
const deadlines = Object.freeze({probe: 9_000, listen: 12_000, speak: 90_000, stop: 4_000});
const stateFor = {probe: 'probing', listen: 'listening', speak: 'speaking'};
const messages = Object.freeze({
  VOICE_UNAVAILABLE: '本机语音需要 Windows 桌面语音组件。',
  VOICE_COMPONENT: '本机的 Windows PowerShell 或 System.Speech 桌面语音组件不可用。',
  VOICE_NO_RECOGNIZER: '没有可用的桌面听写识别器。请在 Windows 语言选项安装需要的「语音」包。',
  VOICE_NO_VOICE: '没有可用的桌面朗读音色。请在 Windows 安装需要的语音。',
  VOICE_INPUT_DEVICE: '默认麦克风当前不可用。请检查默认输入设备及 Windows 的麦克风隐私设置。',
  VOICE_OUTPUT_DEVICE: '默认扬声器当前不可用。请检查 Windows 的声音输出设置。',
  VOICE_NO_SPEECH: '这次没有得到可用的短语音，可以再说一次或直接打字。',
  VOICE_ENGINE: '本机语音这次没有完成，请检查语音组件和默认设备后重试。',
  VOICE_PROTOCOL: '本机语音返回的数据不完整。',
  VOICE_ARGUMENTS: `朗读需要 1–${FRIEND_VOICE_MAX_TEXT} 个字的纯文本。`,
  VOICE_TIMEOUT: '本机语音已超时停止。',
  VOICE_STOPPED: '本机语音已停止。',
  VOICE_STOP_TIMEOUT: '仍在等待本机语音进程退出，当前无法开始新的语音操作。',
  VOICE_BUSY: '已有一项本机语音操作正在进行。',
  VOICE_CLOSED: '本机语音窗口已关闭。',
});
const workerCodes = new Set([
  'VOICE_COMPONENT',
  'VOICE_NO_RECOGNIZER',
  'VOICE_NO_VOICE',
  'VOICE_INPUT_DEVICE',
  'VOICE_OUTPUT_DEVICE',
  'VOICE_NO_SPEECH',
  'VOICE_ENGINE',
]);
const voiceError = code => Object.assign(new Error(messages[code]), {code});

// An immutable script ships with the adapter. `-Command` is always this
// constant; typed/saved text only travels as JSON on stdin, never as a command
// line or SSML. The script starts no child processes and writes no audio files.
const worker = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = [System.Text.UTF8Encoding]::new($false, $true)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

function Send-VoiceResult([hashtable]$Value) {
  $Value.format = 1
  [Console]::WriteLine((ConvertTo-Json -InputObject $Value -Depth 4 -Compress))
}
function Send-VoiceError([string]$Code) {
  Send-VoiceResult @{ ok = $false; code = $Code }
}
function Get-CultureRank([string]$Culture) {
  if ($Culture -eq 'zh-CN') { return 0 }
  if ($Culture -like 'zh-*') { return 1 }
  if ($Culture -eq [System.Globalization.CultureInfo]::CurrentUICulture.Name) { return 2 }
  return 3
}
# Prefer only Microsoft's in-box desktop tokens. Arbitrary third-party SAPI
# providers are not needed for this local adapter (some have their own services).
function Get-DesktopRecognizer {
  [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() |
    Where-Object { $_.Id -match '^MS-[0-9]+-[0-9]+-DESK$' -and $_.AdditionalInfo['Vendor'] -eq 'Microsoft' } |
    Sort-Object @{ Expression = { Get-CultureRank $_.Culture.Name } }, Id |
    Select-Object -First 1
}
function Get-DesktopVoice($Synth) {
  $Synth.GetInstalledVoices() |
    Where-Object { $_.Enabled -and $_.VoiceInfo.Id -like 'TTS_MS_*' -and $_.VoiceInfo.AdditionalInfo['Vendor'] -eq 'Microsoft' } |
    Sort-Object @{ Expression = { Get-CultureRank $_.VoiceInfo.Culture.Name } }, @{ Expression = { $_.VoiceInfo.Id } } |
    Select-Object -First 1
}
function Speak-PrivateText($Synth, $Culture, [string]$Text) {
  if ($Culture.TwoLetterISOLanguageName -ne 'zh') {
    $Synth.Speak($Text)
    return
  }
  # Keep question marks, quoted endings and single-sentence phrasing with SAPI.
  # The plain text parts cannot create controls in the speech prompt.
  $parts = @($Text -split '\u3002(?=\s*[\p{IsCJKUnifiedIdeographs}])' | ForEach-Object { $_.Trim() })
  if ($parts.Count -lt 2) {
    $Synth.Speak($Text)
    return
  }
  $prompt = [System.Speech.Synthesis.PromptBuilder]::new($Culture)
  for ($index = 0; $index -lt $parts.Count; $index++) {
    if ($index -gt 0) { $prompt.AppendBreak([TimeSpan]::FromMilliseconds(320)) }
    $prompt.AppendText($parts[$index])
  }
  $Synth.Speak($prompt)
}
try {
  $request = ConvertFrom-Json -InputObject ([Console]::ReadLine())
  if ($request.operation -cnotin @('probe', 'listen', 'speak')) { Send-VoiceError 'VOICE_ENGINE'; return }
  try { Add-Type -AssemblyName System.Speech } catch { Send-VoiceError 'VOICE_COMPONENT'; return }
  if ($request.operation -ceq 'probe') {
    $recognitionLocale = $null; $synthesisLocale = $null
    try {
      $recognizer = Get-DesktopRecognizer
      if ($null -ne $recognizer) {
        $recognitionLocale = $recognizer.Culture.Name
      }
    } catch { }
    try {
      $synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
      try {
        $selected = Get-DesktopVoice $synth
        if ($null -ne $selected) { $synthesisLocale = $selected.VoiceInfo.Culture.Name }
      } finally { $synth.Dispose() }
    } catch { }
    Send-VoiceResult @{ ok = $true; recognitionLocale = $recognitionLocale; synthesisLocale = $synthesisLocale }
    return
  }
  if ($request.operation -ceq 'listen') {
    $recognizer = Get-DesktopRecognizer
    if ($null -eq $recognizer) { Send-VoiceError 'VOICE_NO_RECOGNIZER'; return }
    $engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($recognizer)
    try {
      try { $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new()) }
      catch { Send-VoiceError 'VOICE_NO_RECOGNIZER'; return }
      $engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(5)
      $engine.BabbleTimeout = [TimeSpan]::FromSeconds(4)
      $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(600)
      $engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(950)
      try { $engine.SetInputToDefaultAudioDevice() }
      catch { Send-VoiceError 'VOICE_INPUT_DEVICE'; return }
      $heard = $engine.Recognize([TimeSpan]::FromSeconds(5))
      if ($null -eq $heard -or [string]::IsNullOrWhiteSpace($heard.Text)) { Send-VoiceError 'VOICE_NO_SPEECH'; return }
      Send-VoiceResult @{ ok = $true; text = $heard.Text; confidence = [double]$heard.Confidence; locale = $recognizer.Culture.Name }
    } finally { $engine.Dispose() }
    return
  }
  if ($request.text -isnot [string] -or [string]::IsNullOrWhiteSpace($request.text) -or $request.text.Length -gt 600) {
    Send-VoiceError 'VOICE_ENGINE'; return
  }
  $synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
  try {
    $selected = Get-DesktopVoice $synth
    if ($null -eq $selected) { Send-VoiceError 'VOICE_NO_VOICE'; return }
    $synth.SelectVoice($selected.VoiceInfo.Name)
    try { $synth.SetOutputToDefaultAudioDevice() }
    catch { Send-VoiceError 'VOICE_OUTPUT_DEVICE'; return }
    Speak-PrivateText $synth $selected.VoiceInfo.Culture $request.text
    Send-VoiceResult @{ ok = $true; locale = $selected.VoiceInfo.Culture.Name }
  } finally { $synth.Dispose() }
} catch {
  Send-VoiceError 'VOICE_ENGINE'
}
`;

function windowsProcess(platform, env) {
  if (platform !== 'win32') return null;
  const found = env.SystemRoot || env.WINDIR;
  if (typeof found !== 'string' || !/^[a-z]:[\\/][^:*?"<>|\u0000-\u001f]*$/iu.test(found)) return null;
  const root = path.win32.normalize(found);
  const system = path.win32.join(root, 'System32');
  const childEnvironment = {SystemRoot: root, WINDIR: root, PATH: `${system};${root}`};
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP']) {
    if (typeof env[key] === 'string' && env[key]) childEnvironment[key] = env[key];
  }
  return {binary: path.win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), env: childEnvironment};
}

const validLocale = locale => typeof locale === 'string' && /^[a-z]{2,3}(?:-[a-z\d]{2,8}){1,3}$/iu.test(locale);
const plainText = value => typeof value === 'string' && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);

function decodeResponse(buffers) {
  let reply;
  try {
    const output = new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(buffers));
    reply = JSON.parse(output);
  } catch {
    throw voiceError('VOICE_PROTOCOL');
  }
  if (reply?.format !== 1 || typeof reply.ok !== 'boolean') throw voiceError('VOICE_PROTOCOL');
  if (!reply.ok) {
    if (!workerCodes.has(reply.code)) throw voiceError('VOICE_PROTOCOL');
    throw voiceError(reply.code);
  }
  return reply;
}

/** `spawnChild`, `platform`, `env` and `timeouts` are trusted host-side seams only. */
export function createFriendVoice({
  onChange,
  spawnChild = spawn,
  platform = process.platform,
  env = process.env,
  timeouts = {},
} = {}) {
  const settings = {...deadlines, ...timeouts};
  for (const kind of Object.keys(deadlines)) {
    if (!Number.isSafeInteger(settings[kind]) || settings[kind] < 1 || settings[kind] > 120_000)
      throw voiceError('VOICE_ARGUMENTS');
  }
  const launch = windowsProcess(platform, env);
  const capability = {
    recognition: launch ? 'unchecked' : 'unavailable',
    synthesis: launch ? 'unchecked' : 'unavailable',
    recognitionLocale: null,
    synthesisLocale: null,
  };
  let active = null,
    closing = false,
    reason = launch ? null : messages.VOICE_UNAVAILABLE;

  const status = () =>
    Object.freeze({
      state: active ? (active.cancelCode ? 'stopping' : stateFor[active.kind]) : closing ? 'closed' : 'idle',
      ...capability,
      ...(reason ? {reason} : {}),
    });
  const changed = () => {
    try {
      onChange?.(status());
    } catch {
      /* UI notification does not own the worker. */
    }
  };
  const setAvailability = (name, locale) => {
    capability[name] = locale ? 'available' : 'unavailable';
    capability[name + 'Locale'] = locale;
  };
  const settleCapability = (kind, reply, failure) => {
    if (failure) {
      if (failure.code === 'VOICE_COMPONENT') {
        setAvailability('recognition', null);
        setAvailability('synthesis', null);
      } else if (failure.code === 'VOICE_NO_RECOGNIZER') setAvailability('recognition', null);
      else if (failure.code === 'VOICE_NO_VOICE') setAvailability('synthesis', null);
      reason = failure.code === 'VOICE_STOPPED' ? null : failure.message;
      return;
    }
    if (kind === 'probe') {
      setAvailability('recognition', reply.recognitionLocale);
      setAvailability('synthesis', reply.synthesisLocale);
      reason = !reply.recognitionLocale
        ? messages.VOICE_NO_RECOGNIZER
        : !reply.synthesisLocale
          ? messages.VOICE_NO_VOICE
          : null;
    } else {
      setAvailability(kind === 'listen' ? 'recognition' : 'synthesis', reply.locale);
      reason = null;
    }
  };

  // Kill this child only. `killed` on Node's ChildProcess is not confirmation;
  // the slot is kept until its own `close` event reports exit and closed pipes.
  const terminate = (job, code) => {
    if (job.closed) return Promise.resolve(true);
    const first = !job.cancelCode;
    if (first) job.cancelCode = code;
    if (!job.reaped) {
      const overdue = new Promise(resolve => {
        job.stopTimer = setTimeout(() => {
          const error = voiceError('VOICE_STOP_TIMEOUT');
          reason = error.message;
          job.reject(error);
          resolve(false);
          changed();
        }, settings.stop);
      });
      job.reaped = Promise.race([job.exited.then(() => true), overdue]);
    }
    if (first) changed();
    if (!job.closed) {
      try {
        job.child.kill('SIGKILL');
      } catch {
        /* Wait for close or report that exit is unconfirmed. */
      }
    }
    return job.reaped;
  };

  const requireIdle = () => {
    if (closing) throw voiceError('VOICE_CLOSED');
    if (active) throw voiceError('VOICE_BUSY');
  };
  const perform = async (kind, text) => {
    requireIdle();
    if (!launch) throw voiceError('VOICE_UNAVAILABLE');
    let child;
    try {
      child = spawnChild(launch.binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Sta', '-Command', worker], {
        windowsHide: true,
        shell: false,
        env: launch.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      const error = voiceError('VOICE_COMPONENT');
      settleCapability(kind, null, error);
      changed();
      throw error;
    }
    let acknowledgeExit, accept, reject;
    const exited = new Promise(resolve => {
      acknowledgeExit = resolve;
    });
    const result = new Promise((resolve, deny) => {
      accept = resolve;
      reject = deny;
    });
    const job = {kind, child, exited, reject, closed: false, cancelCode: null};
    active = job;
    reason = null;
    const output = [];
    let bytes = 0,
      childError = null;
    child.on('error', error => {
      childError = error;
    });
    // An early process error can close the read end before stdin.end().
    child.stdin.on('error', () => {});
    child.stderr.on('error', () => {});
    child.stderr.resume();
    child.stdout.on('error', () => {
      void terminate(job, 'VOICE_PROTOCOL');
    });
    child.stdout.on('data', chunk => {
      if (job.cancelCode) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_RESPONSE_BYTES) {
        void terminate(job, 'VOICE_PROTOCOL');
        return;
      }
      output.push(buffer);
    });
    child.once('close', code => {
      job.closed = true;
      clearTimeout(job.timer);
      clearTimeout(job.stopTimer);
      active = null;
      let reply, failure;
      try {
        if (job.cancelCode) throw voiceError(job.cancelCode);
        if (childError?.code === 'ENOENT' || childError?.code === 'EACCES') throw voiceError('VOICE_COMPONENT');
        if (childError || code !== 0) throw voiceError('VOICE_ENGINE');
        reply = decodeResponse(output);
        if (kind === 'probe') {
          if (![reply.recognitionLocale, reply.synthesisLocale].every(locale => locale === null || validLocale(locale)))
            throw voiceError('VOICE_PROTOCOL');
        } else {
          if (!validLocale(reply.locale)) throw voiceError('VOICE_PROTOCOL');
          if (
            kind === 'listen' &&
            (!plainText(reply.text) ||
              !reply.text.trim() ||
              reply.text.length > 1000 ||
              !Number.isFinite(reply.confidence) ||
              reply.confidence < 0 ||
              reply.confidence > 1)
          )
            throw voiceError('VOICE_PROTOCOL');
        }
      } catch (error) {
        failure = error;
      }
      settleCapability(kind, reply, failure);
      const current = status();
      acknowledgeExit();
      if (failure) reject(failure);
      else if (kind === 'listen') accept({text: reply.text.trim(), confidence: reply.confidence});
      else accept(current);
      changed();
    });
    job.timer = setTimeout(() => {
      void terminate(job, 'VOICE_TIMEOUT');
    }, settings[kind]);
    changed();
    try {
      if (job.cancelCode) child.stdin.end();
      else child.stdin.end(JSON.stringify({operation: kind, ...(kind === 'speak' ? {text} : {})}) + '\n', 'utf8');
    } catch {
      void terminate(job, 'VOICE_ENGINE');
    }
    return result;
  };

  return Object.freeze({
    status,
    async probe() {
      requireIdle();
      if (!launch) return status();
      try {
        return await perform('probe');
      } catch (error) {
        if (error.code !== 'VOICE_COMPONENT') throw error;
        return status();
      }
    },
    listen: () => perform('listen'),
    async speak(args) {
      if (!args || typeof args !== 'object' || Reflect.ownKeys(args).length !== 1) throw voiceError('VOICE_ARGUMENTS');
      const text = Object.getOwnPropertyDescriptor(args, 'text')?.value;
      if (
        !plainText(text) ||
        !text.trim() ||
        text.length > 2 * FRIEND_VOICE_MAX_TEXT ||
        [...text.trim()].length > FRIEND_VOICE_MAX_TEXT
      )
        throw voiceError('VOICE_ARGUMENTS');
      return perform('speak', text.trim());
    },
    async stop() {
      if (active && !(await terminate(active, 'VOICE_STOPPED'))) throw voiceError('VOICE_STOP_TIMEOUT');
      return status();
    },
    async close() {
      if (!closing) {
        closing = true;
        if (!active) changed();
      }
      if (active && !(await terminate(active, 'VOICE_STOPPED'))) throw voiceError('VOICE_STOP_TIMEOUT');
      return status();
    },
  });
}
