/**
 * Netkeiba Race Scraper - Cloudflare Worker (ALL RACES - FULLY AUTOMATED)
 * 
 * This worker automatically discovers and scrapes ALL recent JRA races
 * from Netkeiba - not just graded stakes.
 * 
 * Deploy instructions:
 * 1. npm create cloudflare@latest netkeiba-scraper
 * 2. Choose "Hello World" Worker template
 * 3. Replace the code with this file
 * 4. Run: npm run deploy
 * 5. Your API will be at: https://netkeiba-scraper.YOUR_SUBDOMAIN.workers.dev
 */

// Cache for 6 hours (to get new races faster)
const CACHE_TTL = 21600;

// How many days back to look for races
const DAYS_BACK = 30;

// Maximum number of races to return (to keep response size reasonable)
const MAX_RACES = 100;

const TRACK_MAP = {
  '01': 'Sapporo',
  '02': 'Hakodate',
  '03': 'Fukushima',
  '04': 'Niigata',
  '05': 'Tokyo',
  '06': 'Nakayama',
  '07': 'Chukyo',
  '08': 'Kyoto',
  '09': 'Hanshin',
  '10': 'Kokura'
};

export default {
  async fetch(request, env, ctx) {
    // Handle CORS
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        },
      });
    }

    try {
      // Try to get from cache first
      const cache = caches.default;
      const cacheKey = new Request(request.url, request);
      let response = await cache.match(cacheKey);

      if (response) {
        console.log('Cache hit!');
        return response;
      }

      console.log('Cache miss, generating race IDs...');

      // Generate all possible race IDs for the past month
      const raceIds = generateRecentRaceIds();
      console.log(`Generated ${raceIds.length} possible race IDs`);

      // Fetch details for each race (with parallel requests for speed)
      const races = await fetchRacesInBatches(raceIds);
      console.log(`Successfully fetched ${races.length} races`);

      // Sort by date (newest first)
      races.sort((a, b) => new Date(b.date) - new Date(a.date));

      // Limit to MAX_RACES
      const limitedRaces = races.slice(0, MAX_RACES);

      // Create response
      response = new Response(JSON.stringify(limitedRaces, null, 2), {
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': `public, max-age=${CACHE_TTL}`,
        },
      });

      // Store in cache
      ctx.waitUntil(cache.put(cacheKey, response.clone()));

      return response;

    } catch (error) {
      return new Response(JSON.stringify({ error: error.message, stack: error.stack }), {
        status: 500,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }
  },
};

/**
 * Generate race IDs for all races in the past month
 * Race ID format: YYYYMMDDRRNN
 * - YYYY: Year
 * - MM: Month
 * - DD: Day
 * - RR: Track code (01-10)
 * - NN: Race number (01-12, typically 11 or 12 races per day per track)
 */
function generateRecentRaceIds() {
  const raceIds = [];
  const now = new Date();
  const startDate = new Date(now.getTime() - (DAYS_BACK * 24 * 60 * 60 * 1000));

  // JRA typically races on weekends (Sat/Sun) and some holidays
  // We'll check all days and let the fetch fail for non-race days
  for (let d = new Date(startDate); d <= now; d.setDate(d.getDate() + 1)) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const dateStr = `${year}${month}${day}`;

    // Try all tracks (01-10)
    for (let track = 1; track <= 10; track++) {
      const trackStr = String(track).padStart(2, '0');

      // Try all race numbers (01-12, most days have 11-12 races)
      for (let raceNum = 1; raceNum <= 12; raceNum++) {
        const raceStr = String(raceNum).padStart(2, '0');
        const raceId = `${dateStr}${trackStr}${raceStr}`;
        raceIds.push(raceId);
      }
    }
  }

  return raceIds;
}

/**
 * Fetch races in batches with parallel requests
 */
async function fetchRacesInBatches(raceIds) {
  const races = [];
  const BATCH_SIZE = 10; // Fetch 10 at a time to avoid overwhelming the server
  let id = 1;

  for (let i = 0; i < raceIds.length; i += BATCH_SIZE) {
    const batch = raceIds.slice(i, i + BATCH_SIZE);
    
    // Fetch batch in parallel
    const results = await Promise.allSettled(
      batch.map(raceId => fetchRaceDetails(raceId))
    );

    for (const result of results) {
      if (result.status === 'fulfilled' && result.value) {
        const raceData = result.value;
        if (raceData.horses && raceData.horses.length > 0) {
          raceData.id = id++;
          races.push(raceData);
        }
      }
    }

    // Small delay between batches to be respectful
    if (i + BATCH_SIZE < raceIds.length) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    // Stop if we've found enough races
    if (races.length >= MAX_RACES) {
      break;
    }
  }

  return races;
}

async function fetchRaceDetails(raceId) {
  // Extract race info from race ID
  const year = raceId.substring(0, 4);
  const month = raceId.substring(4, 6);
  const day = raceId.substring(6, 8);
  const trackCode = raceId.substring(8, 10);

  const url = `https://en.netkeiba.com/race/race_result.html?race_id=${raceId}`;

  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });

    // If race doesn't exist, skip it
    if (!response.ok) {
      return null;
    }

    const html = await response.text();

    // Check if this is actually a race result page (has results)
    if (!html.includes('Full Result') && !html.includes('race_table')) {
      return null;
    }

    // Parse HTML
    const raceData = {
      title: extractTitle(html),
      grade: extractGrade(html),
      date: `${year}-${month}-${day}`,
      track: TRACK_MAP[trackCode] || 'Unknown',
      distance: extractDistance(html),
      surface: extractSurface(html),
      horses: extractHorses(html),
      videoUrl: 'https://japanracing.jp/en/',
      resultsUrl: url,
    };

    // Only return if we got horses
    if (raceData.horses.length === 0) {
      return null;
    }

    return raceData;

  } catch (error) {
    // Silently fail for non-existent races
    return null;
  }
}

function extractTitle(html) {
  const match = html.match(/<h1[^>]*>([^<]+)/);
  if (match) {
    let title = match[1].trim();
    title = title.replace(/\(G[123]\)/g, '').trim();
    return title;
  }
  return 'Unknown Race';
}

function extractGrade(html) {
  const match = html.match(/\(G([123])\)/);
  return match ? `G${match[1]}` : '';
}

function extractDistance(html) {
  const match = html.match(/([TD])(\d+)m/);
  return match ? `${match[2]}m` : 'Unknown';
}

function extractSurface(html) {
  const match = html.match(/([TD])(\d+)m/);
  return match ? (match[1] === 'T' ? 'Turf' : 'Dirt') : 'Turf';
}

function extractHorses(html) {
  const horses = [];
  
  const rowRegex = /<tr[^>]*>[\s\S]*?<\/tr>/gi;
  const rows = html.match(rowRegex) || [];

  for (const row of rows) {
    const cellRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    const cells = [];
    let cellMatch;
    
    while ((cellMatch = cellRegex.exec(row)) !== null) {
      cells.push(cellMatch[1]);
    }

    if (cells.length >= 6) {
      try {
        const ppText = cells[2].replace(/<[^>]*>/g, '').trim();
        const pp = parseInt(ppText);
        const horseName = cells[3].replace(/<[^>]*>/g, '').trim();
        const jockey = cells[5].replace(/<[^>]*>/g, '').trim();

        if (!isNaN(pp) && horseName && jockey && pp > 0) {
          horses.push({
            number: pp,
            name: horseName,
            jockey: jockey,
          });
        }
      } catch (e) {
        continue;
      }
    }
  }

  const uniqueHorses = [];
  const seen = new Set();
  
  horses.sort((a, b) => a.number - b.number);
  
  for (const horse of horses) {
    if (!seen.has(horse.number)) {
      seen.add(horse.number);
      uniqueHorses.push(horse);
    }
  }

  return uniqueHorses;
}
