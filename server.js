const express = require('express');
const archiver = require('archiver');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const SONGS_DIR = path.resolve(__dirname, 'songs');
const ALLOWED_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac']);

fs.mkdirSync(SONGS_DIR, { recursive: true });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

let isSeeding = false;
let seedStatus = '';

function fixFilename(name) {
  if (/^[\x00-\xff]+$/.test(name) && /[\x80-\xff]/.test(name)) {
    return Buffer.from(name, 'latin1').toString('utf8');
  }
  return name;
}

function getSafeSongPath(filename) {
  if (typeof filename !== 'string') return null;
  const safeName = path.basename(filename);
  const fullPath = path.resolve(SONGS_DIR, safeName);
  if (!fullPath.startsWith(SONGS_DIR + path.sep)) return null;
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;
  return { safeName, fullPath };
}

function getLocalSongs() {
  const files = fs.readdirSync(SONGS_DIR);
  return files
    .filter((file) => ALLOWED_EXTS.has(path.extname(file).toLowerCase()))
    .map((file) => {
      const fullPath = path.join(SONGS_DIR, file);
      const stats = fs.statSync(fullPath);
      const ext = path.extname(file);
      return {
        filename: file,
        title: path.basename(file, ext).replace(/[_-]+/g, ' '),
        format: ext.replace('.', '').toUpperCase(),
        size: stats.size,
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title));
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, SONGS_DIR),
  filename: (req, file, cb) => {
    const cleanName = path.basename(fixFilename(file.originalname));
    cb(null, cleanName);
  },
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, ALLOWED_EXTS.has(ext));
  },
});

async function downloadToSongs(url, filename) {
  const safeName = path.basename(filename);
  const dest = path.join(SONGS_DIR, safeName);
  if (fs.existsSync(dest)) return;

  const res = await fetch(url, {
    headers: { 'User-Agent': 'KannadaSongsHub/1.0 (local-app)' },
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);

  const buffer = Buffer.from(await res.arrayBuffer());
  await fs.promises.writeFile(dest, buffer);
}

async function seedPublicDomainSongs() {
  if (isSeeding) return;
  isSeeding = true;
  seedStatus = 'Fetching free public-domain Kannada songs...';

  try {
    try {
      seedStatus = 'Downloading: ದೇಶ ದೇಶ ನನ್ನದು (Desha Desha Nannadu)...';
      await downloadToSongs(
        'https://commons.wikimedia.org/wiki/Special:FilePath/%E0%B2%A6%E0%B3%87%E0%B2%B6_%E0%B2%A6%E0%B3%87%E0%B2%B6_%E0%B2%A8%E0%B2%A8%E0%B3%8D%E0%B2%A8%E0%B2%A6%E0%B3%81.ogg',
        'ದೇಶ_ದೇಶ_ನನ್ನದು_(Desha_Desha_Nannadu).ogg'
      );
    } catch (err) {
      console.warn('Skipped Wikimedia track:', err.message);
    }

    const archiveId = 'vidyabhushana-teertha-nammamma-sharade';
    seedStatus = 'Loading Kannada Dasa Sahitya catalog from Internet Archive...';
    const metaRes = await fetch(`https://archive.org/metadata/${archiveId}`, {
      headers: { 'User-Agent': 'KannadaSongsHub/1.0 (local-app)' },
      signal: AbortSignal.timeout(20000),
    });

    if (metaRes.ok) {
      const meta = await metaRes.json();
      const files = meta.files || [];
      let mp3s = files.filter(
        (f) =>
          typeof f.name === 'string' &&
          f.name.toLowerCase().endsWith('.mp3') &&
          !f.name.toLowerCase().endsWith('_64kb.mp3')
      );
      if (mp3s.length === 0) {
        mp3s = files.filter((f) => typeof f.name === 'string' && f.name.toLowerCase().endsWith('.mp3'));
      }

      for (let i = 0; i < mp3s.length; i++) {
        const file = mp3s[i];
        seedStatus = `Downloading track ${i + 1}/${mp3s.length}: ${file.name}`;
        const fileUrl = `https://archive.org/download/${archiveId}/${encodeURIComponent(file.name)}`;
        try {
          await downloadToSongs(fileUrl, file.name);
        } catch (err) {
          console.warn(`Failed to download ${file.name}:`, err.message);
        }
      }
    }

    seedStatus = '';
  } catch (err) {
    console.error('Seeding error:', err.message);
    seedStatus = 'Could not reach online sample catalog (you can still upload local songs).';
  } finally {
    isSeeding = false;
  }
}

app.get('/api/songs', (req, res) => {
  try {
    const songs = getLocalSongs();
    res.json({ songs, isSeeding, seedStatus });
  } catch (err) {
    res.status(500).json({ error: 'Unable to read songs directory' });
  }
});

app.post('/api/seed', (req, res) => {
  seedPublicDomainSongs();
  res.json({ started: true });
});

app.post('/api/upload', upload.array('songs', 50), (req, res) => {
  const count = req.files ? req.files.length : 0;
  res.json({ uploaded: count });
});

app.get('/api/stream/:filename', (req, res) => {
  const song = getSafeSongPath(req.params.filename);
  if (!song) return res.status(404).send('Song not found');
  res.sendFile(song.fullPath);
});

app.get('/api/download/:filename', (req, res) => {
  const song = getSafeSongPath(req.params.filename);
  if (!song) return res.status(404).send('Song not found');
  res.download(song.fullPath, song.safeName);
});

app.post('/api/download-zip', (req, res) => {
  let selectedFiles = [];
  try {
    selectedFiles = typeof req.body.songs === 'string'
      ? JSON.parse(req.body.songs)
      : req.body.songs;
  } catch {
    return res.status(400).send('Invalid song selection payload.');
  }

  if (!Array.isArray(selectedFiles) || selectedFiles.length === 0) {
    return res.status(400).send('No songs selected.');
  }

  const validSongs = selectedFiles.map(getSafeSongPath).filter(Boolean);
  if (validSongs.length === 0) {
    return res.status(404).send('None of the selected songs were found.');
  }

  res.attachment('kannada-songs-bundle.zip');
  const archive = archiver('zip', { zlib: { level: 0 } });

  archive.on('error', (err) => {
    console.error('Archive error:', err);
    if (!res.headersSent) res.status(500).send('Failed to create ZIP archive.');
  });

  archive.pipe(res);
  for (const song of validSongs) {
    archive.file(song.fullPath, { name: song.safeName });
  }
  archive.finalize();
});

app.listen(PORT, () => {
  console.log(`Kannada Music Downloader running at http://localhost:${PORT}`);
  if (getLocalSongs().length === 0) {
    console.log('Songs folder is empty. Auto-loading free Public Domain Kannada songs...');
    seedPublicDomainSongs();
  }
});

