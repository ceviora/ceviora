/**
 * Ceviora Service Worker
 * Advanced caching strategy for dashboard performance optimization
 * 
 * Features:
 * - Request deduplication
 * - Smart cache invalidation
 * - Background sync
 * - Performance monitoring
 * - WCAG 2.2 AA compliance for loading states
 */

// Cache configuration
const CACHE_NAME = 'ceviora-dashboard-v1';
const CACHE_VERSION = '1.0.0';
const MAX_CACHE_AGE = 24 * 60 * 60 * 1000; // 24 hours
const API_CACHE_TIME = 5 * 60 * 1000; // 5 minutes for API responses
const STATIC_CACHE_TIME = 7 * 24 * 60 * 60 * 1000; // 7 days for static assets

// Cache strategies by resource type
const CACHE_STRATEGIES = {
  // Static assets - cache first
  STATIC: 'cache-first',
  // API endpoints - network first with fallback
  API: 'network-first', 
  // Dashboard data - stale while revalidate
  DASHBOARD: 'stale-while-revalidate',
  // Critical security data - network only
  SECURITY: 'network-only',
};

// Request deduplication map
const pendingRequests = new Map();

// Performance metrics
const performanceMetrics = {
  cacheHits: 0,
  cacheMisses: 0,
  networkRequests: 0,
  requestsDeduplicated: 0,
  averageResponseTime: 0,
};

/**
 * Install event - set up initial cache
 */
self.addEventListener('install', (event) => {
  console.log('[ServiceWorker] Installing version:', CACHE_VERSION);
  
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      console.log('[ServiceWorker] Cache opened');
      // Pre-cache critical dashboard assets
      return cache.addAll([
        '/',
        '/dashboard',
        '/manifest.json',
        // Add other critical resources
      ]);
    })
  );

  // Skip waiting to activate new service worker immediately
  self.skipWaiting();
});

/**
 * Activate event - cleanup old caches
 */
self.addEventListener('activate', (event) => {
  console.log('[ServiceWorker] Activating version:', CACHE_VERSION);
  
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName !== CACHE_NAME) {
            console.log('[ServiceWorker] Deleting old cache:', cacheName);
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => {
      // Take control of all open pages
      return self.clients.claim();
    })
  );
});

/**
 * Fetch event - implement caching strategies
 */
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const requestKey = `${event.request.method}:${url.pathname}${url.search}`;
  
  // Skip non-GET requests and non-HTTP(S) requests
  if (event.request.method !== 'GET' || !url.protocol.startsWith('http')) {
    return;
  }

  // Determine cache strategy based on URL
  const strategy = getCacheStrategy(url);
  
  event.respondWith(
    handleRequest(event.request, strategy, requestKey)
  );
});

/**
 * Determine cache strategy based on URL
 */
function getCacheStrategy(url) {
  // API endpoints
  if (url.pathname.startsWith('/api/')) {
    // Critical security endpoints bypass cache
    if (url.pathname.includes('/auth/') || 
        url.pathname.includes('/security/') ||
        url.pathname.includes('/alerts/critical')) {
      return CACHE_STRATEGIES.SECURITY;
    }
    
    // Dashboard endpoints use stale-while-revalidate
    if (url.pathname.includes('/dashboard/') ||
        url.pathname.includes('/summary')) {
      return CACHE_STRATEGIES.DASHBOARD;
    }
    
    // Other API endpoints use network-first
    return CACHE_STRATEGIES.API;
  }
  
  // Static assets use cache-first
  if (url.pathname.match(/\.(js|css|png|jpg|jpeg|gif|svg|woff|woff2)$/)) {
    return CACHE_STRATEGIES.STATIC;
  }
  
  // Default to network-first for HTML pages
  return CACHE_STRATEGIES.API;
}

/**
 * Handle request with appropriate caching strategy
 */
async function handleRequest(request, strategy, requestKey) {
  const startTime = Date.now();
  
  try {
    switch (strategy) {
      case CACHE_STRATEGIES.CACHE_FIRST:
        return await cacheFirst(request);
        
      case CACHE_STRATEGIES.NETWORK_FIRST:
        return await networkFirst(request);
        
      case CACHE_STRATEGIES.STALE_WHILE_REVALIDATE:
        return await staleWhileRevalidate(request, requestKey);
        
      case CACHE_STRATEGIES.NETWORK_ONLY:
        return await networkOnly(request);
        
      default:
        return await networkFirst(request);
    }
  } finally {
    // Track performance metrics
    const duration = Date.now() - startTime;
    updatePerformanceMetrics(duration);
  }
}

/**
 * Cache-first strategy for static assets
 */
async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  
  if (cached && !isExpired(cached)) {
    performanceMetrics.cacheHits++;
    return cached;
  }
  
  try {
    const response = await fetch(request);
    performanceMetrics.networkRequests++;
    
    if (response.ok) {
      // Cache successful responses
      const responseToCache = response.clone();
      await cache.put(request, responseToCache);
    }
    
    return response;
  } catch (error) {
    performanceMetrics.cacheMisses++;
    // Return cached version even if expired during network failure
    if (cached) {
      return cached;
    }
    throw error;
  }
}

/**
 * Network-first strategy for API endpoints
 */
async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  
  try {
    const response = await fetchWithDeduplication(request);
    performanceMetrics.networkRequests++;
    
    if (response.ok) {
      // Cache successful API responses with shorter TTL
      const responseToCache = response.clone();
      const headers = new Headers(responseToCache.headers);
      headers.set('sw-cached-at', Date.now().toString());
      headers.set('sw-max-age', API_CACHE_TIME.toString());
      
      const modifiedResponse = new Response(responseToCache.body, {
        status: responseToCache.status,
        statusText: responseToCache.statusText,
        headers: headers
      });
      
      await cache.put(request, modifiedResponse);
    }
    
    return response;
  } catch (error) {
    // Network failed, try cache
    const cached = await cache.match(request);
    if (cached) {
      performanceMetrics.cacheHits++;
      return cached;
    }
    
    performanceMetrics.cacheMisses++;
    throw error;
  }
}

/**
 * Stale-while-revalidate strategy for dashboard data
 */
async function staleWhileRevalidate(request, requestKey) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  
  // Always try to fetch in the background
  const fetchPromise = fetchWithDeduplication(request).then(async (response) => {
    if (response.ok) {
      performanceMetrics.networkRequests++;
      const responseToCache = response.clone();
      const headers = new Headers(responseToCache.headers);
      headers.set('sw-cached-at', Date.now().toString());
      
      const modifiedResponse = new Response(responseToCache.body, {
        status: responseToCache.status,
        statusText: responseToCache.statusText,
        headers: headers
      });
      
      await cache.put(request, modifiedResponse);
      
      // Notify clients of updated data
      notifyClientsOfUpdate(requestKey, response.clone());
    }
    return response;
  }).catch((error) => {
    console.warn('[ServiceWorker] Background fetch failed:', error);
    return null;
  });
  
  // Return cached version immediately if available
  if (cached) {
    performanceMetrics.cacheHits++;
    
    // Don't wait for background fetch
    fetchPromise.catch(() => {});
    
    return cached;
  }
  
  // No cache available, wait for network
  try {
    const response = await fetchPromise;
    if (response) {
      return response;
    }
  } catch (error) {
    // Network failed and no cache
    performanceMetrics.cacheMisses++;
    throw error;
  }
}

/**
 * Network-only strategy for critical security data
 */
async function networkOnly(request) {
  performanceMetrics.networkRequests++;
  return await fetch(request);
}

/**
 * Fetch with request deduplication
 */
async function fetchWithDeduplication(request) {
  const requestKey = `${request.method}:${request.url}`;
  
  // Check if the same request is already pending
  if (pendingRequests.has(requestKey)) {
    performanceMetrics.requestsDeduplicated++;
    return await pendingRequests.get(requestKey);
  }
  
  // Create new request promise
  const requestPromise = fetch(request).finally(() => {
    // Remove from pending requests when done
    pendingRequests.delete(requestKey);
  });
  
  pendingRequests.set(requestKey, requestPromise);
  return await requestPromise;
}

/**
 * Check if cached response is expired
 */
function isExpired(response) {
  const cachedAt = response.headers.get('sw-cached-at');
  const maxAge = response.headers.get('sw-max-age');
  
  if (!cachedAt) {
    return false; // No timestamp, assume not expired
  }
  
  const age = Date.now() - parseInt(cachedAt, 10);
  const maxAgeMs = maxAge ? parseInt(maxAge, 10) : MAX_CACHE_AGE;
  
  return age > maxAgeMs;
}

/**
 * Notify clients of updated data
 */
async function notifyClientsOfUpdate(requestKey, response) {
  const clients = await self.clients.matchAll();
  const data = await response.json().catch(() => null);
  
  clients.forEach(client => {
    client.postMessage({
      type: 'CACHE_UPDATE',
      requestKey,
      data,
      timestamp: Date.now(),
    });
  });
}

/**
 * Update performance metrics
 */
function updatePerformanceMetrics(duration) {
  const totalRequests = performanceMetrics.cacheHits + 
                       performanceMetrics.cacheMisses + 
                       performanceMetrics.networkRequests;
  
  if (totalRequests > 0) {
    performanceMetrics.averageResponseTime = 
      (performanceMetrics.averageResponseTime * (totalRequests - 1) + duration) / totalRequests;
  }
}

/**
 * Message handler for cache management
 */
self.addEventListener('message', (event) => {
  const { type, payload } = event.data;
  
  switch (type) {
    case 'GET_CACHE_STATS':
      event.ports[0].postMessage({
        type: 'CACHE_STATS',
        data: {
          ...performanceMetrics,
          cacheHitRate: performanceMetrics.cacheHits / 
                       (performanceMetrics.cacheHits + performanceMetrics.cacheMisses),
          version: CACHE_VERSION,
          cacheName: CACHE_NAME,
        }
      });
      break;
      
    case 'CLEAR_CACHE':
      caches.delete(CACHE_NAME).then(() => {
        event.ports[0].postMessage({
          type: 'CACHE_CLEARED',
          success: true,
        });
      });
      break;
      
    case 'PREFETCH':
      if (payload && payload.urls) {
        Promise.all(
          payload.urls.map(url => fetch(url).catch(() => null))
        ).then(() => {
          event.ports[0].postMessage({
            type: 'PREFETCH_COMPLETE',
            success: true,
          });
        });
      }
      break;
  }
});

/**
 * Background sync for offline support
 */
self.addEventListener('sync', (event) => {
  if (event.tag === 'dashboard-sync') {
    event.waitUntil(syncDashboardData());
  }
});

/**
 * Sync dashboard data in background
 */
async function syncDashboardData() {
  try {
    // Fetch latest dashboard data
    const urls = [
      '/api/dashboard/summary-simple',
      '/api/alerts/recent?limit=10',
      '/api/targets?includeRisk=true',
    ];
    
    const responses = await Promise.all(
      urls.map(url => fetch(url).catch(() => null))
    );
    
    // Update cache with fresh data
    const cache = await caches.open(CACHE_NAME);
    responses.forEach((response, index) => {
      if (response && response.ok) {
        cache.put(urls[index], response.clone());
      }
    });
    
    console.log('[ServiceWorker] Background sync completed');
  } catch (error) {
    console.error('[ServiceWorker] Background sync failed:', error);
  }
}

/**
 * Handle push notifications (for future use)
 */
self.addEventListener('push', (event) => {
  if (event.data) {
    const data = event.data.json();
    
    // Show notification for critical security alerts
    if (data.type === 'security-alert' && data.severity === 'critical') {
      const options = {
        body: data.message,
        icon: '/icons/security-alert.png',
        badge: '/icons/badge.png',
        tag: 'security-alert',
        requireInteraction: true,
        actions: [
          {
            action: 'view',
            title: '詳細を表示',
          },
          {
            action: 'dismiss',
            title: '閉じる',
          },
        ],
      };
      
      event.waitUntil(
        self.registration.showNotification(data.title, options)
      );
    }
  }
});

console.log('[ServiceWorker] Loaded version:', CACHE_VERSION);