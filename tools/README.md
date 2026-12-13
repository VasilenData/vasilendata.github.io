# CV source and build

The two one-page CVs share factual source data in `cv_data.json`. Each variant has its own headline, summary, three selected projects and portfolio skills.

The layout adapts the single-column structure of [Jake's Resume](https://github.com/jakegut/resume) to a Python/ReportLab renderer. It uses a centered contact header, aligned role dates, restrained section rules and hanging bullets. The MIT attribution is in `TEMPLATE_NOTICE.txt`.

## Build

Install `reportlab` and `pypdf`, then run from the repository root:

```sh
python tools/build_cv.py --font-dir C:/Windows/Fonts
```

The renderer requires and embeds Calibri regular, bold and italic TTF files. Supply your own licensed font directory if building elsewhere; the repository does not redistribute the font files. Font substitution can alter wrapping, so the build reports missing fonts instead of silently substituting a different layout.

Optional `--source` and `--output-dir` arguments allow a separate source file or preview directory. Default output files are `vasilen-kanchev-cv.pdf` and `vasilen-kanchev-cv-analytics.pdf` at the repository root.

## Verification

The build checks one page per variant, extractable role titles and promotion dates, key factual text, three projects per variant, and all contact/project link annotations. It fails rather than reducing the body font if content exceeds one page.

Render both PDFs and inspect them before publishing. Check spacing, wrapping, legibility, page boundaries and contact/project destinations; successful text extraction alone does not establish visual quality or guarantee ATS compatibility.

Keep professional and portfolio tools separate. Keep the Gosian reporting app's October 2026 start and the scope the user supplied (140 creators, 6 platforms, refreshed every 8 hours, replaced manual payroll). Time-saving and cost-reduction amounts are omitted because no measured baseline has been supplied; restore a quantified claim only after recording its calculation and scope. The three selected projects are Restatement Radar, Meterwork and NYC Taxi. Radar's weekly run is DuckDB and dbt on GitHub Actions; its BigQuery evidence is a one-off sandbox re-run on 13 December 2026 that matched DuckDB on 15 of 15 checks, not a production warehouse. Meterwork runs on Render and Neon free tiers with synthetic data, not customer traffic. NYC's 12 November 2026 measurement includes the current publisher; source-change exercises use 30,000 sample rows and AWS remains undeployed. Finance Mart's retail data is historical public data, while its operational events and subscription extensions are synthetic; its dbt evidence runs DuckDB and PostgreSQL adapters and does not establish managed cloud warehouse operation. Formatting edits and repository tests are not evidence of new professional experience, human review or independent technical performance.
