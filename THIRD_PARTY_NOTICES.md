# Third-Party Notices

Postbox includes curated open-source terminal color palettes, self-hosted web fonts and viewers for files.
This document lists each third-party component, its upstream source, its copyright notice, and the verbatim text of its license.

## Built-In Terminal Color Themes

| Theme Family | Built-In Scheme IDs | License (SPDX) | Copyright / Author | Upstream Repository |
| --- | --- | --- | --- | --- |
| Postbox Airmail, Letterpress, Carbon and Cassis | `airmail-light`, `airmail-dark`, `letterpress-light`, `letterpress-dark`, `carbon-light`, `carbon-dark`, `cassis-light`, `cassis-dark` | MIT | Copyright (c) Postbox Contributors | Postbox (original palettes) |
| Postbox Postmark, Harbor, Honey, Ink and Warm Paper | `postmark-light`, `postmark-dark`, `harbor-light`, `harbor-dark`, `honey-light`, `honey-dark`, `ink-light`, `ink-dark`, `warm-paper-light`, `warm-paper-dark` | MIT | Copyright (c) Postbox Contributors | Postbox (original palette) |
| Catppuccin | `catppuccin-latte`, `catppuccin-mocha` | MIT | Copyright (c) 2021 Catppuccin | https://github.com/catppuccin/palette |
| Tokyo Night | `tokyo-night` | MIT | Copyright (c) 2018-present Enkia | https://github.com/enkia/tokyo-night-vscode-theme |
| Tokyo Night Day | `tokyo-night-day` | MIT AND Apache-2.0 | Copyright (c) 2018-present Enkia; Copyright (c) Folke Lemaitre | https://github.com/folke/tokyonight.nvim |
| Rosé Pine | `rose-pine-dawn`, `rose-pine` | MIT | Copyright (c) 2023 Rosé Pine | https://github.com/rose-pine/rose-pine-theme |
| Gruvbox | `gruvbox-light`, `gruvbox-dark` | MIT | Copyright (c) Pavel Pertsev (morhetz); Copyright (c) 2020 Ellison Leão | https://github.com/morhetz/gruvbox; https://github.com/ellisonleao/gruvbox.nvim |
| Kanagawa | `kanagawa-lotus`, `kanagawa-wave` | MIT | Copyright (c) 2021 Tommaso Laurenzi | https://github.com/rebelot/kanagawa.nvim |
| Nord | `nord` | MIT | Copyright (c) 2016-present Sven Greb | https://github.com/nordtheme/nord |
| Solarized | `solarized-light`, `solarized-dark` | MIT | Copyright (c) 2011 Ethan Schoonover | https://github.com/altercation/solarized |

### Component Attributions

#### Postbox Original Palettes (Airmail, Ink, Warm Paper, and Related)
- Built-in IDs: `airmail-light`, `airmail-dark`, `letterpress-light`, `letterpress-dark`, `carbon-light`, `carbon-dark`, `cassis-light`, `cassis-dark`, `postmark-light`, `postmark-dark`, `harbor-light`, `harbor-dark`, `honey-light`, `honey-dark`, `ink-light`, `ink-dark`, `warm-paper-light`, `warm-paper-dark`
- License: MIT
- Notice: `Copyright (c) Postbox Contributors`
- Source: Original Postbox palettes.

#### Catppuccin
- Built-in IDs: `catppuccin-latte`, `catppuccin-mocha`
- License: MIT
- Notice: `Copyright (c) 2021 Catppuccin`
- Upstream: https://github.com/catppuccin/palette

#### Tokyo Night & Tokyo Night Day
- Built-in IDs: `tokyo-night` (MIT), `tokyo-night-day` (MIT AND Apache-2.0)
- Original palette license: MIT
- Original palette notice: `Copyright (c) 2018-present Enkia`
- Original palette upstream: https://github.com/enkia/tokyo-night-vscode-theme
- Day/Storm adaptation license: Apache-2.0
- Day/Storm adaptation notice: `Copyright (c) Folke Lemaitre`
- Day/Storm adaptation upstream: https://github.com/folke/tokyonight.nvim

#### Rosé Pine
- Built-in IDs: `rose-pine-dawn`, `rose-pine`
- License: MIT
- Notice: `Copyright (c) 2023 Rosé Pine`
- Upstream: https://github.com/rose-pine/rose-pine-theme

#### Gruvbox
- Built-in IDs: `gruvbox-light`, `gruvbox-dark`
- License: MIT
- Notices: `Copyright (c) Pavel Pertsev (morhetz)`; `Copyright (c) 2020 Ellison Leão`
- Upstream: https://github.com/morhetz/gruvbox and https://github.com/ellisonleao/gruvbox.nvim

#### Kanagawa
- Built-in IDs: `kanagawa-lotus`, `kanagawa-wave`
- License: MIT
- Notice: `Copyright (c) 2021 Tommaso Laurenzi`
- Upstream: https://github.com/rebelot/kanagawa.nvim

#### Nord
- Built-in IDs: `nord`
- License: MIT
- Notice: `Copyright (c) 2016-present Sven Greb`
- Upstream: https://github.com/nordtheme/nord

#### Solarized
- Built-in IDs: `solarized-light`, `solarized-dark`
- License: MIT
- Notice: `Copyright (c) 2011 Ethan Schoonover`
- Upstream: https://github.com/altercation/solarized

---

## Bundled Web Fonts

### Instrument Sans
- Files: `web/fonts/instrument-sans-latin.woff2`
- License: SIL Open Font License 1.1 (`OFL-1.1`)
- Notice: `Copyright 2022 The Instrument Sans Project Authors (https://github.com/Instrument/instrument-sans)`
- Upstream: https://github.com/Instrument/instrument-sans

### IBM Plex Mono
- Files: `web/fonts/ibm-plex-mono-400-latin.woff2`, `web/fonts/ibm-plex-mono-500-latin.woff2`
- License: SIL Open Font License 1.1 (`OFL-1.1`)
- Notice: `Copyright © 2017 IBM Corp. with Reserved Font Name "Plex"`
- Upstream: https://github.com/IBM/plex

---

## Rust Crates for Artifact Files

The `postbox` binary links these crates for uploads, archives and the page check.

| Crate | License (SPDX) | Copyright / Author | Upstream Repository |
| --- | --- | --- | --- |
| command-fds | Apache-2.0 | Copyright The Android Open Source Project | https://github.com/google/command-fds |
| crc32fast | MIT OR Apache-2.0 | Copyright (c) 2018 Sam Rijs, Alex Crichton and contributors | https://github.com/srijs/rust-crc32fast |
| nix | MIT | Copyright (c) 2015 Carl Lerche and nix-rust Authors | https://github.com/nix-rust/nix |
| rustix | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | Copyright (c) the rustix contributors | https://github.com/bytecodealliance/rustix |
| rustls-native-certs | Apache-2.0 OR ISC OR MIT | Copyright (c) 2016 Joseph Birr-Pixton | https://github.com/rustls/rustls-native-certs |

## File Viewers

The built-in viewers for 3D models and PDF files are in `web/viewer/dist`. A Postbox server gives this document at `/viewer/libs/LICENSES.txt`.

| Component | License (SPDX) | Copyright / Author | Upstream Repository |
| --- | --- | --- | --- |
| three.js | MIT | Copyright © 2010-2026 three.js authors | https://github.com/mrdoob/three.js |
| Draco decoder | Apache-2.0 | Copyright The Draco Authors (Google) | https://github.com/google/draco |
| Basis Universal transcoder | Apache-2.0 | Copyright Binomial LLC | https://github.com/BinomialLLC/basis_universal |
| PDF.js | Apache-2.0 | Copyright Mozilla Foundation | https://github.com/mozilla/pdf.js |
| Adobe character maps, in `pdf.data` | BSD-3-Clause | Copyright 1990-2009 Adobe Systems Incorporated | https://github.com/adobe-type-tools/cmap-resources |
| Foxit fonts, in `pdf.data` | BSD-3-Clause | Copyright 2014 PDFium Authors | https://pdfium.googlesource.com/pdfium |
| OpenJPEG decoder, in `pdf.data` | BSD-2-Clause | Copyright (c) 2002-2014 Universite catholique de Louvain and others | https://github.com/uclouvain/openjpeg |
| PDFium JBIG2 decoder, in `pdf.data` | BSD-3-Clause OR Apache-2.0 | Copyright 2014 PDFium Authors | https://pdfium.googlesource.com/pdfium |
| qcms, in `pdf.data` | MIT | Copyright (C) 2009-2024 Mozilla Corporation; Copyright (C) 1998-2007 Marti Maria | https://github.com/FirefoxGraphics/qcms |

## Verbatim License Texts

### MIT License

```text
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Apache License, Version 2.0

```text
Apache License
Version 2.0, January 2004
http://www.apache.org/licenses/

TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

1. Definitions.

"License" shall mean the terms and conditions for use, reproduction, and distribution as defined by Sections 1 through 9 of this document.

"Licensor" shall mean the copyright owner or entity authorized by the copyright owner that is granting the License.

"Legal Entity" shall mean the union of the acting entity and all other entities that control, are controlled by, or are under common control with that entity. For the purposes of this definition, "control" means (i) the power, direct or indirect, to cause the direction or management of such entity, whether by contract or otherwise, or (ii) ownership of fifty percent (50%) or more of the outstanding shares, or (iii) beneficial ownership of such entity.

"You" (or "Your") shall mean an individual or Legal Entity exercising permissions granted by this License.

"Source" form shall mean the preferred form for making modifications, including but not limited to software source code, documentation source, and configuration files.

"Object" form shall mean any form resulting from mechanical transformation or translation of a Source form, including but not limited to compiled object code, generated documentation, and conversions to other media types.

"Work" shall mean the work of authorship, whether in Source or Object form, made available under the License, as indicated by a copyright notice that is included in or attached to the work (an example is provided in the Appendix below).

"Derivative Works" shall mean any work, whether in Source or Object form, that is based on (or derived from) the Work and for which the editorial revisions, annotations, elaborations, or other modifications represent, as a whole, an original work of authorship. For the purposes of this License, Derivative Works shall not include works that remain separable from, or merely link (or bind by name) to the interfaces of, the Work and Derivative Works thereof.

"Contribution" shall mean any work of authorship, including the original version of the Work and any modifications or additions to that Work or Derivative Works thereof, that is intentionally submitted to Licensor for inclusion in the Work by the copyright owner or by an individual or Legal Entity authorized to submit on behalf of the copyright owner. For the purposes of this License, "submitted" means any form of electronic, verbal, or written communication sent to the Licensor or its representatives, including but not limited to communication on electronic mailing lists, source code control systems, and issue tracking systems that are managed by, or on behalf of, the Licensor for the purpose of discussing and improving the Work, but excluding communication that is conspicuously marked or otherwise designated in writing by the copyright owner as "Not a Contribution."

"Contributor" shall mean Licensor and any individual or Legal Entity on behalf of whom a Contribution has been received by Licensor and subsequently incorporated within the Work.

2. Grant of Copyright License. Subject to the terms and conditions of this License, each Contributor hereby grants to You a perpetual, worldwide, non-exclusive, no-charge, royalty-free, irrevocable copyright license to reproduce, prepare Derivative Works of, publicly display, publicly perform, sublicense, and distribute the Work and such Derivative Works in Source or Object form.

3. Grant of Patent License. Subject to the terms and conditions of this License, each Contributor hereby grants to You a perpetual, worldwide, non-exclusive, no-charge, royalty-free, irrevocable (except as stated in this section) patent license to make, have made, use, offer to sell, sell, import, and otherwise transfer the Work, where such license applies only to those patent claims licensable by such Contributor that are necessarily infringed by their Contribution(s) alone or by combination of their Contribution(s) with the Work to which such Contribution(s) was submitted. If You institute patent litigation against any entity (including a cross-claim or counterclaim in a lawsuit) alleging that the Work or a Contribution incorporated within the Work constitutes direct or contributory patent infringement, then any patent licenses granted to You under this License for that Work shall terminate as of the date such litigation is filed.

4. Redistribution. You may reproduce and distribute copies of the Work or Derivative Works thereof in any medium, with or without modifications, and in Source or Object form, provided that You meet the following conditions:

     (a) You must give any other recipients of the Work or Derivative Works a copy of this License; and

     (b) You must cause any modified files to carry prominent notices stating that You changed the files; and

     (c) You must retain, in the Source form of any Derivative Works that You distribute, all copyright, patent, trademark, and attribution notices from the Source form of the Work, excluding those notices that do not pertain to any part of the Derivative Works; and

     (d) If the Work includes a "NOTICE" text file as part of its distribution, then any Derivative Works that You distribute must include a readable copy of the attribution notices contained within such NOTICE file, excluding those notices that do not pertain to any part of the Derivative Works, in at least one of the following places: within a NOTICE text file distributed as part of the Derivative Works; within the Source form or documentation, if provided along with the Derivative Works; or, within a display generated by the Derivative Works, if and wherever such third-party notices normally appear. The contents of the NOTICE file are for informational purposes only and do not modify the License. You may add Your own attribution notices within Derivative Works that You distribute, alongside or as an addendum to the NOTICE text from the Work, provided that such additional attribution notices cannot be construed as modifying the License.

     You may add Your own copyright statement to Your modifications and may provide additional or different license terms and conditions for use, reproduction, or distribution of Your modifications, or for any such Derivative Works as a whole, provided Your use, reproduction, and distribution of the Work otherwise complies with the conditions stated in this License.

5. Submission of Contributions. Unless You explicitly state otherwise, any Contribution intentionally submitted for inclusion in the Work by You to the Licensor shall be under the terms and conditions of this License, without any additional terms or conditions. Notwithstanding the above, nothing herein shall supersede or modify the terms of any separate license agreement you may have executed with Licensor regarding such Contributions.

6. Trademarks. This License does not grant permission to use the trade names, trademarks, service marks, or product names of the Licensor, except as required for reasonable and customary use in describing the origin of the Work and reproducing the content of the NOTICE file.

7. Disclaimer of Warranty. Unless required by applicable law or agreed to in writing, Licensor provides the Work (and each Contributor provides its Contributions) on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied, including without limitation any warranties or conditions of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A PARTICULAR PURPOSE. You are solely responsible for determining the appropriateness of using or redistributing the Work and assume any risks associated with Your exercise of permissions under this License.

8. Limitation of Liability. In no event and under no legal theory, whether in tort (including negligence), contract, or otherwise, unless required by applicable law (such as deliberate and grossly negligent acts) or agreed to in writing, shall any Contributor be liable to You for damages, including any direct, indirect, special, incidental, or consequential damages of any character arising as a result of this License or out of the use or inability to use the Work (including but not limited to damages for loss of goodwill, work stoppage, computer failure or malfunction, or any and all other commercial damages or losses), even if such Contributor has been advised of the possibility of such damages.

9. Accepting Warranty or Additional Liability. While redistributing the Work or Derivative Works thereof, You may choose to offer, and charge a fee for, acceptance of support, warranty, indemnity, or other liability obligations and/or rights consistent with this License. However, in accepting such obligations, You may act only on Your own behalf and on Your sole responsibility, not on behalf of any other Contributor, and only if You agree to indemnify, defend, and hold each Contributor harmless for any liability incurred by, or claims asserted against, such Contributor by reason of your accepting any such warranty or additional liability.

END OF TERMS AND CONDITIONS
```

### SIL Open Font License, Version 1.1

```text
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical writer or
other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE FONT SOFTWARE.
```

### Adobe Character Maps (BSD 3-Clause)

```text
Copyright 1990-2009 Adobe Systems Incorporated.
All rights reserved.

Redistribution and use in source and binary forms, with or
without modification, are permitted provided that the
following conditions are met:

Redistributions of source code must retain the above
copyright notice, this list of conditions and the following
disclaimer.

Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following
disclaimer in the documentation and/or other materials
provided with the distribution.

Neither the name of Adobe Systems Incorporated nor the names
of its contributors may be used to endorse or promote
products derived from this software without specific prior
written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND
CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR
CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT
NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR
OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### Foxit Fonts from PDFium (BSD 3-Clause)

```text
Copyright 2014 PDFium Authors. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google Inc. nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### OpenJPEG (BSD 2-Clause)

```text
The copyright in this software is being made available under the 2-clauses
BSD License, included below. This software may be subject to other third
party and contributor rights, including patent rights, and no such rights
are granted under this license.

Copyright (c) 2002-2014, Universite catholique de Louvain (UCL), Belgium
Copyright (c) 2002-2014, Professor Benoit Macq
Copyright (c) 2003-2014, Antonin Descampe
Copyright (c) 2003-2009, Francois-Olivier Devaux
Copyright (c) 2005, Herve Drolon, FreeImage Team
Copyright (c) 2002-2003, Yannick Verschueren
Copyright (c) 2001-2003, David Janssens
Copyright (c) 2011-2012, Centre National d'Etudes Spatiales (CNES), France
Copyright (c) 2012, CS Systemes d'Information, France

All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:
1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS `AS IS'
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED.  IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
```

### qcms (MIT)

```text
qcms
Copyright (C) 2009-2024 Mozilla Corporation
Copyright (C) 1998-2007 Marti Maria

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the "Software"),
to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Software, and to permit persons to whom the Software
is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## See Also

- [Project Overview](README.md)
