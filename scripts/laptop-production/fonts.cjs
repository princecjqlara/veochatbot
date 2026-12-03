// Deterministic system-font fallback for offline laptop builds.
module.exports = new Proxy({}, { get: () => "@font-face { font-family: 'Inter'; src: local('Arial'); font-style: normal; font-weight: 100 900; font-display: swap; }" });
