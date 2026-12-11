// api/balance.js
const getSupabase = require('./_db');
const supabase = getSupabase();

const CONFIG_YEAR = 1900;
const CONFIG_DATE = '1900-01-01';

// Helper waktu WIB (UTC+7) agar akurat di server Vercel (UTC)
function getNowWIB() {
  return new Date(Date.now() + 7 * 60 * 60 * 1000);
}

async function readAnnConfig() {
  const { data, error } = await supabase
    .from('work_calendar')
    .select('description')
    .eq('year', CONFIG_YEAR)
    .eq('date', CONFIG_DATE)
    .limit(1);
  if (error) throw error;
  if (data && data.length > 0 && data[0].description) {
    try {
      const parsed = JSON.parse(data[0].description);
      return {
        pending: parsed.pending || null,
        history: Array.isArray(parsed.history) ? parsed.history : []
      };
    } catch (_) {}
  }
  return { pending: null, history: [] };
}

async function writeAnnConfig(cfg) {
  const payload = JSON.stringify({
    pending: cfg.pending || null,
    history: Array.isArray(cfg.history) ? cfg.history : []
  });
  await supabase
    .from('work_calendar')
    .delete()
    .eq('date', CONFIG_DATE);
  const { error } = await supabase
    .from('work_calendar')
    .insert({ year: CONFIG_YEAR, date: CONFIG_DATE, description: payload });
  if (error) throw error;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    // ── GET: Ambil status antrean update masal & riwayat rollover ─────────
    if (req.method === 'GET') {
      const nowWIB = getNowWIB();
      const currentYear = nowWIB.getUTCFullYear();
      const targetYear = currentYear + 1;

      const [cfg, calRes] = await Promise.all([
        readAnnConfig(),
        supabase.from('work_calendar')
          .select('date')
          .eq('year', targetYear)
          .limit(1)
      ]);

      const pendingInfo = (cfg.pending && Number(cfg.pending.year) === targetYear)
        ? cfg.pending
        : cfg.pending;

      return res.status(200).json({
        ok: true,
        currentYear,
        targetYear,
        hasCalendar: Boolean(calRes.data && calRes.data.length > 0),
        pending: pendingInfo,
        history: cfg.history.slice(0, 10)
      });
    }

    // ── PUT: Update saldo individual ──────────────────────────────────────
    if (req.method === 'PUT') {
      const { nik, ann_y1, ann_y2, ann_y3, big_leave } = req.body || {};
      if (!nik) return res.status(400).json({ error: 'NIK wajib' });
      const fields = {};
      if (ann_y1 !== undefined) fields.ann_y1 = ann_y1;
      if (ann_y2 !== undefined) fields.ann_y2 = ann_y2;
      if (ann_y3 !== undefined) fields.ann_y3 = ann_y3;
      if (big_leave !== undefined) fields.big_leave = big_leave;
      const { error } = await supabase.from('employees').update(fields).eq('nik', nik);
      if (error) throw error;
      return res.status(200).json({ ok: true });
    }

    // ── POST: Update masal (Desember) / Eksekusi rollover (1 Jan) ────────
    if (req.method === 'POST') {
      const { action, dept, amount, year } = req.body || {};

      // ── AKSI 1: Rollover otomatis tahun baru (Y3 hangus, Y2->Y3, Y1->Y2, Y1=pending)
      // Rollover HANYA boleh berjalan saat memasuki tahun baru (bulan Januari)
      if (action === 'rollover') {
        const nowWIB = getNowWIB();
        const currentYear = nowWIB.getUTCFullYear();
        const currentMonth = nowWIB.getUTCMonth(); // 0 = Januari

        // Jika belum masuk bulan Januari pada pergantian tahun baru, abaikan
        if (currentMonth !== 0) {
          return res.status(200).json({ ok: true, skipped: true, reason: 'Rollover hanya berjalan di bulan Januari saat tahun baru' });
        }

        const cfg = await readAnnConfig();

        // Cek apakah rollover tahun ini sudah dieksekusi di database
        if (cfg.history.some(h => Number(h.year) === currentYear)) {
          return res.status(200).json({ ok: true, alreadyDone: true, year: currentYear });
        }

        // Ambil pending update masal untuk 1 Januari tahun ini jika ada
        const bulkPlan = (cfg.pending && Number(cfg.pending.year) === currentYear)
          ? cfg.pending
          : null;

        // Kunci lebih awal agar tidak terjadi double-rollover jika 2 user login bersamaan di 1 Januari
        const lockEntry = {
          year: currentYear,
          executedAt: new Date().toISOString(),
          inProgress: true
        };
        cfg.history.unshift(lockEntry);
        await writeAnnConfig(cfg);

        try {
          // Ambil semua karyawan
          const { data: emps, error: empErr } = await supabase
            .from('employees')
            .select('nik, name, dept, status, join_date, ann_y1, ann_y2, ann_y3');
          if (empErr) throw empErr;

          let totalExpiredY3 = 0;
          const payloads = (emps || []).map(e => {
            const oldY3 = e.ann_y3 || 0;
            const oldY2 = e.ann_y2 || 0;
            const oldY1 = e.ann_y1 || 0;
            totalExpiredY3 += oldY3;

            // Pergeseran: Y3 hangus, Y2 masuk ke Y3, Y1 masuk ke Y2
            const newY3 = oldY2;
            const newY2 = oldY1;
            let newY1 = 0;

            // Jika ada update masal yang dijadwalkan untuk 1 Januari tahun ini:
            if (bulkPlan && (e.status === 'tetap' || bulkPlan.includeContract)) {
              let add = Number(bulkPlan.amount || 0);
              if (e.join_date) {
                const jd = new Date(String(e.join_date).slice(0, 10) + 'T12:00:00');
                const eligYear = jd.getFullYear() + 1;
                const eligMonth = jd.getMonth(); // 0 = Jan ... 11 = Des

                if (eligYear > currentYear) {
                  add = 0;
                } else if (eligYear === currentYear) {
                  const sisaBulan = 12 - eligMonth;
                  add = Math.min(add, Math.max(0, sisaBulan));
                }
              }
              newY1 = Math.max(0, add);
            }

            return { nik: e.nik, ann_y3: newY3, ann_y2: newY2, ann_y1: newY1 };
          });

          // Eksekusi update dalam batch per 20 karyawan agar aman dari rate limit / timeout
          const BATCH_SIZE = 20;
          for (let i = 0; i < payloads.length; i += BATCH_SIZE) {
            const batch = payloads.slice(i, i + BATCH_SIZE);
            const results = await Promise.all(
              batch.map(p =>
                supabase.from('employees').update({
                  ann_y3: p.ann_y3,
                  ann_y2: p.ann_y2,
                  ann_y1: p.ann_y1
                }).eq('nik', p.nik)
              )
            );
            const failed = results.find(r => r && r.error);
            if (failed) throw failed.error;
          }

          // Perbarui catatan rollover tahun ini dengan hasil akhir & bersihkan pending tahun ini
          cfg.history[0] = {
            year: currentYear,
            executedAt: new Date().toISOString(),
            totalEmployees: payloads.length,
            totalExpiredY3,
            bulkApplied: Boolean(bulkPlan),
            bulkAmount: bulkPlan ? bulkPlan.amount : 0
          };
          if (bulkPlan) cfg.pending = null;
          await writeAnnConfig(cfg);

          return res.status(200).json({
            ok: true,
            shiftedYear: currentYear,
            totalUpdated: payloads.length,
            totalExpiredY3,
            bulkApplied: Boolean(bulkPlan)
          });
        } catch (rollErr) {
          // Rollback lock jika terjadi error sebelum selesai
          cfg.history = cfg.history.filter(h => !(Number(h.year) === currentYear && h.inProgress));
          await writeAnnConfig(cfg).catch(() => {});
          throw rollErr;
        }
      }

      // ── AKSI 2: Update masal cuti tahunan (Dijadwalkan di Desember untuk 1 Jan)
      const targetYear = parseInt(year, 10);
      const days = parseInt(amount, 10);
      if (!days || days < 1) return res.status(400).json({ error: 'Jumlah hari tidak valid (minimal 1 hari)' });
      if (!targetYear) return res.status(400).json({ error: 'Tahun update tidak valid' });

      const nowWIB = getNowWIB();
      const currentMonth = nowWIB.getUTCMonth(); // 0 = Jan, 11 = Des

      // Aturan 1: Update masal harus dilakukan di bulan Desember
      if (currentMonth !== 11) {
        return res.status(400).json({
          error: `Update masal cuti tahunan hanya dapat dilakukan pada bulan Desember setelah kesepakatan kalender kerja & cuti (Bulan saat ini: ${new Date().toLocaleDateString('id-ID', { month: 'long', timeZone: 'Asia/Jakarta' })}).`
        });
      }

      // Validasi kalender kerja tahun target sudah diinput
      const { data: calCheck, error: calErr } = await supabase
        .from('work_calendar')
        .select('date')
        .eq('year', targetYear)
        .limit(1);
      if (calErr) throw calErr;
      if (!calCheck || calCheck.length === 0) {
        return res.status(400).json({
          error: `Kalender kerja tahun ${targetYear} belum diinput/disepakati. Silakan input kalender kerja tahun ${targetYear} terlebih dahulu di menu Kalender Kerja.`
        });
      }

      // Simpan jadwal update masal ke konfigurasi sistem (work_calendar 1900-01-01)
      const targetEffectiveDate = `${targetYear}-01-01`;
      const schedulePayload = {
        amount: days,
        year: targetYear,
        dept: dept || 'ALL',
        scheduledAt: new Date().toISOString(),
        effectiveDate: targetEffectiveDate
      };

      const cfg = await readAnnConfig();
      cfg.pending = schedulePayload;
      await writeAnnConfig(cfg);

      // Hitung pratinjau jumlah karyawan tetap yang akan mendapatkan kuota
      let q = supabase.from('employees').select('nik').eq('status', 'tetap');
      if (dept && dept !== 'ALL') q = q.eq('dept', dept);
      const { data: countData } = await q;

      return res.status(200).json({
        ok: true,
        scheduled: true,
        targetYear,
        effectiveDate: targetEffectiveDate,
        amount: days,
        previewCount: (countData || []).length,
        message: `Jadwal update masal cuti tahunan tahun ${targetYear} (${days} hari) berhasil disimpan. Kuota Y1 akan otomatis aktif pada tanggal 1 Januari ${targetYear} saat perpindahan saldo tahun baru.`
      });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('balance error:', err);
    return res.status(500).json({ error: err.message });
  }
};
