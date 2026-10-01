const fs = require('fs/promises');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

function registerHlsRoutes(app, resolveSafePath, options = {}) {
  const hlsDir = options.hlsDir || process.env.HLS_DIR || '/tmp/file-browser-hls';
  const maxWidth = Number(process.env.DIRECT_PLAY_MAX_WIDTH || 1280);
  const maxHeight = Number(process.env.DIRECT_PLAY_MAX_HEIGHT || 720);
  const maxVideoBitrate = Number(process.env.DIRECT_PLAY_MAX_VIDEO_BITRATE_KBPS || 2500) * 1000;
  const maxAudioBitrate = Number(process.env.DIRECT_PLAY_MAX_AUDIO_BITRATE_KBPS || 192) * 1000;
  const maxFps = Number(process.env.DIRECT_PLAY_MAX_FPS || 30);
  let hlsProcess = null;
  let hlsState = { status: 'idle', error: '', version: 0 };

  const stopHlsProcess = () => {
    if (hlsProcess && !hlsProcess.killed) hlsProcess.kill('SIGTERM');
    hlsProcess = null;
  };

  const resetHlsDir = async () => {
    stopHlsProcess();
    await fs.rm(hlsDir, { recursive: true, force: true });
    await fs.mkdir(hlsDir, { recursive: true });
  };

  const isPlaylistReady = async () => {
    try {
      const playlist = await fs.readFile(path.join(hlsDir, 'index.m3u8'), 'utf8');
      return playlist.includes('#EXTINF:') && playlist.includes('.ts');
    } catch {
      return false;
    }
  };

  const probeVideo = async (filePath) => {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,bit_rate,r_frame_rate',
      '-of', 'json',
      filePath,
    ]);
    return JSON.parse(stdout).streams || [];
  };

  const canStreamOriginalFile = async (filePath) => {
    try {
      const ext = path.extname(filePath).slice(1).toLowerCase();
      if (!['mp4', 'm4v', 'mov'].includes(ext)) return false;
      const streams = await probeVideo(filePath);
      const video = streams.find((stream) => stream.codec_type === 'video');
      const audio = streams.find((stream) => stream.codec_type === 'audio');
      const [fpsNum, fpsDen] = (video?.r_frame_rate || '0/0').split('/').map(Number);
      const fps = fpsNum && fpsDen ? fpsNum / fpsDen : 0;

      return video?.codec_name === 'h264'
        && video?.pix_fmt === 'yuv420p'
        && video.width <= maxWidth
        && video.height <= maxHeight
        && (!Number(video.bit_rate || 0) || Number(video.bit_rate || 0) <= maxVideoBitrate)
        && (!fps || fps <= maxFps)
        && (!audio || (['aac', 'mp3'].includes(audio.codec_name)
          && (!Number(audio.bit_rate || 0) || Number(audio.bit_rate || 0) <= maxAudioBitrate)));
    } catch (err) {
      console.error(`[ffprobe] ${err.message}`);
      return false;
    }
  };

  const findSubtitle = async (filePath, targetPath) => {
    const names = await fs.readdir(path.dirname(targetPath));
    const baseName = path.parse(targetPath).name;
    const type = ['srt', 'ass', 'vtt'].find((ext) => names.includes(`${baseName}.${ext}`));
    if (!type) return null;
    const subtitlePath = path.posix.join(path.posix.dirname(filePath), `${baseName}.${type}`);
    return { url: `file/content?path=${encodeURIComponent(subtitlePath)}`, type };
  };

  app.get('/api/file/playback/start', async (req, res) => {
    try {
      const filePath = req.query.path;
      if (!filePath) return res.status(400).json({ error: 'Path is required' });
      const targetPath = await resolveSafePath(filePath);
      const stat = await fs.stat(targetPath);
      if (!stat.isFile()) return res.status(400).json({ error: 'Path is not a regular file' });
      const subtitle = await findSubtitle(filePath, targetPath);

      if (await canStreamOriginalFile(targetPath)) {
        return res.json({
          status: 'ready',
          type: path.extname(targetPath).slice(1).toLowerCase(),
          url: `file/content?path=${encodeURIComponent(filePath)}`,
          subtitle,
        });
      }

      const version = Date.now();
      await resetHlsDir();
      hlsState = { status: 'processing', error: '', version };

      const proc = spawn('ffmpeg', [
        '-hide_banner', '-loglevel', 'warning', '-fflags', '+genpts', '-i', targetPath,
        '-map', '0:v:0', '-map', '0:a:0?', '-vf', "fps=30,scale='min(1280,iw)':-2",
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p',
        '-g', '120', '-keyint_min', '120', '-sc_threshold', '0', '-force_key_frames', 'expr:gte(t,n_forced*4)',
        '-c:a', 'aac', '-b:a', '96k', '-f', 'hls', '-hls_time', '4', '-hls_list_size', '0',
        '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments',
        '-hls_segment_filename', path.join(hlsDir, `segment_${version}_%05d.ts`),
        path.join(hlsDir, 'index.m3u8'),
      ], { stdio: ['ignore', 'ignore', 'pipe'] });

      hlsProcess = proc;
      proc.stderr.on('data', (data) => console.error(`[ffmpeg hls] ${data.toString().trim()}`));
      proc.on('close', (code) => {
        if (hlsProcess !== proc) return;
        hlsState = code === 0
          ? { status: 'complete', error: '', version }
          : { status: 'error', error: `ffmpeg exited with code ${code}`, version };
        hlsProcess = null;
      });
      proc.on('error', (err) => {
        if (hlsProcess !== proc) return;
        hlsState = { status: 'error', error: err.message, version };
        hlsProcess = null;
      });

      res.json({ status: 'processing', statusUrl: 'file/playback/status', subtitle });
    } catch (err) {
      stopHlsProcess();
      hlsState = { status: 'error', error: 'Failed to prepare video stream', version: hlsState.version };
      res.status(500).json({ error: 'Failed to prepare video stream' });
    }
  });

  app.get('/api/file/playback/status', async (req, res) => {
    if (hlsState.status === 'complete' || (hlsState.status === 'processing' && await isPlaylistReady())) {
      return res.json({ status: 'ready', type: 'm3u8', url: `file/hls/index.m3u8?v=${hlsState.version}` });
    }
    if (hlsState.status === 'error') return res.status(500).json({ status: 'error', error: hlsState.error });
    res.json({ status: hlsState.status });
  });

  app.post('/api/file/playback/stop', (req, res) => {
    stopHlsProcess();
    hlsState = { status: 'idle', error: '', version: hlsState.version };
    res.json({ status: 'stopped' });
  });

  app.get('/api/file/hls/:name', (req, res) => {
    const name = req.params.name;
    if (!/^index\.m3u8$|^segment_\d+_\d{5}\.ts$/.test(name)) return res.status(400).json({ error: 'Invalid HLS file' });
    res.sendFile(path.join(hlsDir, name), {
      headers: {
        'Content-Type': name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
        'Cache-Control': 'no-store',
      },
    }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'HLS file not ready' });
    });
  });
}

module.exports = { registerHlsRoutes };
