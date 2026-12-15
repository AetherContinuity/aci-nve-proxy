# ACI NVE Hydro Proxy

Cloudflare Worker joka hakee Norjan vesivarantotilanteen NVE:n 
Magasinstatistikk-rajapinnasta ja laskee hydro_RF-kertoimen 
ACI Winter Endurance Monitorin FS(p)-komponentille.

## Endpoint

GET https://aci-nve-proxy.ruotsalainen-marko.workers.dev/?week=current

## Vastaus

{
  "filling_pct": 68.4,
  "median_pct": 71.2,
  "hydro_RF": 0.961,
  "label": "normal",
  "week": "2026-W15"
}

## hydro_RF tulkinta

- > 1.05 = high (yli mediaanin)
- 0.85–1.05 = normal
- < 0.85 = low (kuivuus)
- < 0.70 = severe drought

## Käyttö WEM:ssä

FS(p) = (nuclear + hydro × hydro_RF) / consumption

## Välimuisti

Workers Cache (`wrangler.toml`: `[cache]` `enabled = true`), ei Cache
API:a (`caches.default`) — se ei toimi workers.dev-osoitteissa. TTL 6 h
`Cache-Control`-otsikolla. NVE julkaisee viikoittain, joten sama vastaus
kelpaa useille dashboard-latauksille ilman uutta ylävirtakutsua.

## Käyttökäytäntö (15.12.2026, v13.0)

ACI-Geno `tieto/PROXYKAYTANTO.md`: selaimen Origin rajattu ACI:n sivuihin (pyynnöt ilman Originia sallitaan),
IP-raja 30 / 60 s (`READ_LIMIT`), vain GET, `/health` (versio, rajoitin, onko avain asetettu). Olemassa olevat katot ja
välimuisti ennallaan. `X-Upstream-URL`-otsake poistettu vastauksista. Testi: `node test/kaytanto.test.mjs`.
