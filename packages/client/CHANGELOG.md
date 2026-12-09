# Changelog

## [1.5.0](https://github.com/baranwang/media-ref/compare/client-v1.4.0...client-v1.5.0) (2026-12-09)


### Features

* close change requests the live collection already covers instead of rejecting them ([#375](https://github.com/baranwang/media-ref/issues/375)) ([55773d2](https://github.com/baranwang/media-ref/commit/55773d2896d7288e39c783b00c7e378b36858a70))

## [1.4.0](https://github.com/baranwang/media-ref/compare/client-v1.3.0...client-v1.4.0) (2026-12-01)


### Features

* **db,core,website:** show trailer-only film pages as 待上映 and flip them when the feature goes live ([#240](https://github.com/baranwang/media-ref/issues/240)) ([#246](https://github.com/baranwang/media-ref/issues/246)) ([3cddbac](https://github.com/baranwang/media-ref/commit/3cddbac7e651dc6ac7399c7581628850041e50a9))

## [1.3.0](https://github.com/baranwang/media-ref/compare/client-v1.2.0...client-v1.3.0) (2026-11-30)


### Features

* **api,client,website:** redirect merged media URLs to the canonical media ([#214](https://github.com/baranwang/media-ref/issues/214)) ([#219](https://github.com/baranwang/media-ref/issues/219)) ([96ece5d](https://github.com/baranwang/media-ref/commit/96ece5d68d941017c44ec916cfbeba37246a45b7))
* **api,website:** let reviewers and owners call ReviewerService with a review API key ([#215](https://github.com/baranwang/media-ref/issues/215)) ([#220](https://github.com/baranwang/media-ref/issues/220)) ([3b2b4ed](https://github.com/baranwang/media-ref/commit/3b2b4ed0d751b730af5f36ba02611006fa2da95c))

## [1.2.0](https://github.com/baranwang/media-ref/compare/client-v1.1.2...client-v1.2.0) (2026-11-28)


### Features

* **api:** MCP server at /mcp generated from the public proto ([#164](https://github.com/baranwang/media-ref/issues/164)) ([7453edf](https://github.com/baranwang/media-ref/commit/7453edf4fccdb1fcc51410b857b797ce3c7dc6b9))
* **website:** developer docs at /docs (quickstart + GetMedia) ([#163](https://github.com/baranwang/media-ref/issues/163)) ([c6260de](https://github.com/baranwang/media-ref/commit/c6260defe31e7530b50e0512c03b7c23bb960a03))

## [1.1.2](https://github.com/baranwang/media-ref/compare/client-v1.1.1...client-v1.1.2) (2026-11-28)


### Bug Fixes

* **review-agent:** map an entry holding two episodes to the first and leave the second unmapped ([#159](https://github.com/baranwang/media-ref/issues/159)) ([7512675](https://github.com/baranwang/media-ref/commit/7512675e8ec7d91b23c135a3c0312488373b62c5))

## [1.1.1](https://github.com/baranwang/media-ref/compare/client-v1.1.0...client-v1.1.1) (2026-11-27)


### Bug Fixes

* **core:** a season needs every platform its confirmed Douban subject lists ([#130](https://github.com/baranwang/media-ref/issues/130)) ([#138](https://github.com/baranwang/media-ref/issues/138)) ([3f864b5](https://github.com/baranwang/media-ref/commit/3f864b577c2972a3cd445358fdf344a54c03d945))

## [1.1.0](https://github.com/baranwang/media-ref/compare/client-v1.0.0...client-v1.1.0) (2026-11-27)


### Features

* a rejected change request shows that its collection went live elsewhere ([#97](https://github.com/baranwang/media-ref/issues/97)) ([b7b6683](https://github.com/baranwang/media-ref/commit/b7b66831f0078ab4f70626135ac73c21d75b7283))
* people comment on change requests; the review agent verifies, acts and replies ([#91](https://github.com/baranwang/media-ref/issues/91)) ([8ecaa97](https://github.com/baranwang/media-ref/commit/8ecaa97612005006f9b48aff4b558e149ff4387b))
* public 探索动态 page (/agent) showing what the exploration agent does ([#80](https://github.com/baranwang/media-ref/issues/80)) ([754935f](https://github.com/baranwang/media-ref/commit/754935fbe7ea4b29c4fbf0a49b77bf18d9be7e7d))
* review agent before human review ([#79](https://github.com/baranwang/media-ref/issues/79)) ([5a0c7e8](https://github.com/baranwang/media-ref/commit/5a0c7e8ea188af616dddca1da59947cb532992b9))


### Bug Fixes

* preserve verified media links and recover associations from fresh evidence ([#104](https://github.com/baranwang/media-ref/issues/104)) ([cac4b1c](https://github.com/baranwang/media-ref/commit/cac4b1c3ff38d8c0df62f03dbf10a84426a914bb))

## 1.0.0 (2026-11-26)


### Features

* implement media-ref v1 specification ([#1](https://github.com/baranwang/media-ref/issues/1)) ([#34](https://github.com/baranwang/media-ref/issues/34)) ([2d0e6e5](https://github.com/baranwang/media-ref/commit/2d0e6e5b69ae8e5d497f25e8bd13969f14b8dddc))
