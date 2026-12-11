#!/usr/bin/env python3
"""Run executable user behaviors against disposable local services."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from scripts.testing.runtime import ensure_venv_python

if __name__ == '__main__':
    ensure_venv_python(
        (3, 11),
        ROOT / '.venv-bdd',
        'Use Python 3.11+ to install BDD dependencies: python3 -m venv .venv-bdd && .venv-bdd/bin/pip install -r scripts/bdd/requirements.txt',
        require_module='behave',
        script=__file__,
    )
from scripts.bdd.coverage import write_report, catalog
from scripts.productization.qualify import pg_bin


BEHAVIOR_WEIGHTS = {
    'UI-LEARNING-01': 120,
    'LEARNING-01': 100,
    'RUNTIME-01': 60,
    'NATIVE-WALK-01': 40,
}
LANE_CASE_WEIGHTS = {
    'browser': 8,
    'runtime': 10,
    'sdk': 3,
    'identity': 3,
    'service': 1,
}


def behavior_weight(identifier, spec):
    if identifier in BEHAVIOR_WEIGHTS:
        return BEHAVIOR_WEIGHTS[identifier]
    return spec.get('cases', 1) * LANE_CASE_WEIGHTS.get(spec.get('lane'), 1)


def shard_partition(inventory, count):
    bins = [[] for _ in range(count)]
    loads = [0] * count
    ordered = sorted(
        inventory.items(),
        key=lambda item: (-behavior_weight(item[0], item[1]), item[0]),
    )
    for identifier, spec in ordered:
        target = min(range(count), key=lambda idx: (loads[idx], idx))
        bins[target].append(identifier)
        loads[target] += behavior_weight(identifier, spec)
    return bins


# Written into every evidence directory this runner uses. The runner clears its previous
# results only in a directory that holds the marker, so --output cannot empty someone else's.
OUTPUT_MARKER = '.acclimate-bdd-output'
# The default directories belong to the runner even when an older run left them unmarked.
DEFAULT_OUTPUTS = (ROOT / 'artifacts' / 'bdd', ROOT / 'artifacts' / 'bdd-dev')


def prepare_output(out, owned=DEFAULT_OUTPUTS):
    """Make out a private evidence directory without the previous run's results.

    An existing directory must be empty, hold the marker or be a default one. Anything else
    (`--output .`, `--output ~`) is refused before it is changed.
    """
    if out.exists() and not out.is_dir():
        raise SystemExit(f'--output {out} is not a directory')
    if (out.is_dir() and out not in owned and not (out / OUTPUT_MARKER).is_file()
            and any(out.iterdir())):
        raise SystemExit(f'--output {out} is not empty and was not created by this runner '
                         f'(it has no {OUTPUT_MARKER}). Choose a new or empty directory.')
    out.mkdir(parents=True, exist_ok=True)
    out.chmod(0o700)
    (out / OUTPUT_MARKER).touch()
    for filename in ['results.json', 'coverage.md', 'coverage.json']:
        (out / filename).unlink(missing_ok=True)
    for name in ['junit', 'failures']:
        if (out / name).exists():
            shutil.rmtree(out / name)
    return out


def run_behave(command, out, parallel):
    formatter = ['--format', 'scripts.bdd.formatter:BehaviorJSONFormatter', '--outfile']
    results = out / 'results.json'
    if not parallel:
        return subprocess.run([*command, *formatter, str(results)]).returncode

    # console.feature takes about as long as the rest of the suite combined.
    # Each process owns its service and database. JUnit writes one file per feature.
    (out / 'junit').mkdir(exist_ok=True)
    pattern = r'(?:^|/)console\.feature$'
    with tempfile.TemporaryDirectory(dir=out) as temporary:
        def run_group(group):
            path = Path(temporary) / (group + '.json')
            result = subprocess.run([*command, '--' + group, pattern, *formatter, str(path)],
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            print(result.stdout, end='', flush=True)
            try:
                return result.returncode, json.loads(path.read_text())
            except (FileNotFoundError, json.JSONDecodeError):
                print(f'Missing or incomplete Behave output for --{group} {pattern}', file=sys.stderr)
                return 1, []

        with ThreadPoolExecutor(max_workers=2) as pool:
            groups = list(pool.map(run_group, ['include', 'exclude']))
    combined = [feature for _, features in groups for feature in features]
    results.write_text(json.dumps(combined, indent=2) + '\n')
    return int(any(code for code, _ in groups))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-bin')
    parser.add_argument('--lane',choices=['all','service','sdk','browser','identity','runtime'],default='all')
    parser.add_argument('--output',type=Path,help='Private evidence directory (defaults to artifacts/bdd or artifacts/bdd-dev)')
    parser.add_argument('--name',help='Behave scenario-name regular expression')
    parser.add_argument('--tags',help='Additional Behave tag expression')
    parser.add_argument('--skip-build',action='store_true',help='Use existing Rust, SDK and console builds')
    parser.add_argument('--parallel', action='store_true', help='Run the console feature alongside the other features')
    parser.add_argument('--shard', nargs=2, type=int, metavar=('INDEX', 'COUNT'),
                        help='Run one 1-based partition of the reviewed behavior IDs')
    parser.add_argument('--dev-console',action='store_true',help='Exercise Vite development modules instead of the production console')
    args=parser.parse_args()
    pg=pg_bin(args.pg_bin)
    os.chdir(ROOT)
    inventory=json.loads((ROOT/'scripts/bdd/inventory.json').read_text())
    if catalog(ROOT)!=inventory:
        sys.exit('Feature stories differ from the reviewed behavior inventory. Review and update scripts/bdd/inventory.json.')
    shard_tags=None
    if args.shard:
        index, count=args.shard
        if not 1 <= index <= count <= len(inventory):
            parser.error('--shard requires 1 <= INDEX <= COUNT <= the number of behaviors')
        shard_tags=' or '.join('@'+identifier for identifier in sorted(shard_partition(inventory, count)[index-1]))
    out=prepare_output(args.output.resolve() if args.output else ROOT/'artifacts'/('bdd-dev' if args.dev_console else 'bdd'))
    if not args.skip_build:
        for command in [['scripts/cargo-agent','build','--locked'],['npm','run','build:packages']]+([['npm','run','build:console']] if args.lane in ['all','browser','runtime'] else []):
            subprocess.run(command,check=True)
    if not args.shard:
        subprocess.run([sys.executable,'-m','unittest','scripts.bdd.test_coverage'],check=True)
    command=[sys.executable,'-m','behave','features','-D','pg_bin='+pg,'-D','artifact_dir='+str(out),'--format','progress','--outfile','-','--junit','--junit-directory',str(out/'junit')]
    if args.dev_console: command+=['-D','console_mode=dev']
    lanes={'service':'not @browser and not @sdk and not @adapter and not @runtime','sdk':'@sdk','browser':'@browser','identity':'@adapter','runtime':'@runtime'}
    if args.lane!='all': command+=['--tags',lanes[args.lane]]
    if args.tags: command+=['--tags',args.tags]
    if shard_tags: command+=['--tags',shard_tags]
    if args.name: command+=['--name',args.name]
    code=run_behave(command, out, args.parallel)
    if not (out/'results.json').exists(): return code or 1
    complete=write_report(ROOT/'scripts/bdd/inventory.json',out/'results.json',out)
    print('Behavior report: '+str(out/'coverage.md'),flush=True)
    full=args.lane=='all' and not (args.name or args.tags or args.shard)
    if full and not complete:
        print('Full coverage failed: a behavior or variant is missing, skipped, undefined or failing.',file=sys.stderr)
        return 1
    if not full: print('Selected run only; see report for behaviors not exercised.')
    return code

if __name__=='__main__':
    raise SystemExit(main())
