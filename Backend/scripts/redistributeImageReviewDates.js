#!/usr/bin/env node
const { readFile } = require('node:fs/promises');

const IMAGE_REVIEW = `EXISTS (
  SELECT 1 FROM review_images AS image
  WHERE image.reviewId = review.id AND image.fileType = 'image'
)`;
const MONTHS = ['09', '10', '11'];

function createPlan(year, rows) {
  const nextMonth = new Map();
  return rows.map(({ id, brandId, createdAt }) => {
    // Keep each brand's split balanced, preserving the original clock time.
    // September and November end on the 30th.
    const index = nextMonth.get(brandId) || 0;
    nextMonth.set(brandId, index + 1);
    const month = MONTHS[index % MONTHS.length];
    const day = month === '10' ? createdAt.slice(8, 10) : String(Math.min(30, Number(createdAt.slice(8, 10)))).padStart(2, '0');
    return { id, brandId, before: createdAt, after: `${year}-${month}-${day}${createdAt.slice(10)}` };
  });
}

async function main([year, flag, path, ...extra]) {
  if (!/^20\d{2}$/.test(year || '') || extra.length || (flag && (flag !== '--apply' || !path))) {
    throw new Error('Usage: node scripts/redistributeImageReviewDates.js YEAR [--apply PLAN.json]');
  }

  const plan = path ? JSON.parse(await readFile(path, 'utf8')) : null;
  // Keep the preview output machine-readable when redirected to a plan file.
  process.env.DOTENV_CONFIG_QUIET = 'true';
  const { sequelize } = require('../config/db.js');
  const { QueryTypes } = require('sequelize');
  const range = { start: `${year}-10-01 00:00:00`, end: `${year}-11-01 00:00:00` };

  try {
    const rows = await sequelize.query(`
      SELECT review.id, review.brandId,
        DATE_FORMAT(DATE_ADD(review.createdAt, INTERVAL 330 MINUTE), '%Y-%m-%d %H:%i:%s.%f') AS createdAt
      FROM reviews AS review
      WHERE review.createdAt >= DATE_SUB(:start, INTERVAL 330 MINUTE)
        AND review.createdAt < DATE_SUB(:end, INTERVAL 330 MINUTE) AND ${IMAGE_REVIEW}
      ORDER BY review.brandId, review.createdAt, review.id
    `, { replacements: range, type: QueryTypes.SELECT });
    const entries = createPlan(year, rows);

    if (!plan) {
      const counts = Object.fromEntries(MONTHS.map(month => [month, 0]));
      for (const entry of entries) counts[entry.after.slice(5, 7)]++;
      console.log(JSON.stringify({ year, timeZone: 'Asia/Kolkata', counts, entries }, null, 2));
      return;
    }

    if (plan.year !== year || JSON.stringify(plan.entries) !== JSON.stringify(entries)) {
      throw new Error('The reviewed plan differs from the current image review rows. Generate a fresh plan before applying.');
    }
    const changes = entries.filter(entry => entry.before !== entry.after);
    await sequelize.transaction(async (transaction) => {
      for (const entry of changes) {
        const [, count] = await sequelize.query(`
          UPDATE reviews AS review
          SET createdAt = DATE_SUB(CAST(:after AS DATETIME(6)), INTERVAL 330 MINUTE)
          WHERE review.id = :id AND review.brandId <=> :brandId
            AND review.createdAt = DATE_SUB(CAST(:before AS DATETIME(6)), INTERVAL 330 MINUTE)
            AND ${IMAGE_REVIEW}
        `, { replacements: entry, transaction, type: QueryTypes.UPDATE });
        if (count !== 1) throw new Error(`Review ${entry.id} changed during the update. All changes were rolled back.`);
      }
    });
    console.log(`Updated ${changes.length} review dates. Kept ${entries.length - changes.length} in October.`);
  } finally {
    await sequelize.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { createPlan };
