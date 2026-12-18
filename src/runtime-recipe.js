/**
 * Versions and wheel indexes verified for the managed subtitle runtime.
 * Keep this module free of I/O so selection and argument construction stay testable.
 */
export const RUNTIME_RECIPE = Object.freeze({
  schema: 1,
  python: Object.freeze({
    version: '3.12.10',
    architecture: 'amd64',
    installer: Object.freeze({
      file: 'python-3.12.10-amd64.exe',
      size: 26964224,
      sha256: '67b5635e80ea51072b87941312d00ec8927c4db9ba18938f7ad2d27b328b95fb',
    }),
  }),
  packages: Object.freeze({
    torch: Object.freeze({
      name: 'torch',
      version: '2.11.0',
      cuda: '12.8',
      cudaIndex: 'https://download.pytorch.org/whl/cu128',
      cpuIndex: 'https://download.pytorch.org/whl/cpu',
    }),
    transformers: Object.freeze({ name: 'transformers', version: '5.27.1' }),
    numpy: Object.freeze({ name: 'numpy', version: '2.5.5' }),
  }),
  torchDependencies: Object.freeze([
    'filelock',
    'typing-extensions',
    'setuptools',
    'sympy',
    'networkx',
    'jinja2',
    'fsspec',
  ]),
})

const TORCH_PREFERENCES = new Set(['auto', 'cpu', 'cuda'])

export function parseTorchPreference(env = process.env) {
  const value = String(env.DSH_SUBTITLE_TORCH || 'auto').trim().toLowerCase()
  if (!TORCH_PREFERENCES.has(value)) {
    throw new Error(`Invalid DSH_SUBTITLE_TORCH=${JSON.stringify(env.DSH_SUBTITLE_TORCH)}; expected auto, cpu or cuda`)
  }
  return value
}

/** Pick the wheel family without touching the runtime or any GPU driver. */
export function planTorchInstall({ preference = 'auto', nvidiaAvailable = false, recipe = RUNTIME_RECIPE } = {}) {
  if (!TORCH_PREFERENCES.has(preference)) throw new Error(`unknown torch preference: ${preference}`)
  const torch = recipe.packages.torch
  if (preference === 'cpu') {
    return { backend: 'cpu', index: torch.cpuIndex, reason: 'CPU selected by DSH_SUBTITLE_TORCH=cpu' }
  }
  if (preference === 'cuda') {
    return {
      backend: 'cuda',
      index: torch.cudaIndex,
      reason: nvidiaAvailable
        ? 'CUDA forced by DSH_SUBTITLE_TORCH=cuda; NVIDIA GPU detected'
        : 'CUDA forced by DSH_SUBTITLE_TORCH=cuda; NVIDIA GPU was not detected by nvidia-smi',
      warning: !nvidiaAvailable,
    }
  }
  if (!nvidiaAvailable) {
    return {
      backend: 'cpu',
      index: torch.cpuIndex,
      reason: 'no usable NVIDIA GPU was detected; using the CPU wheel',
    }
  }
  return {
    backend: 'cuda',
    index: torch.cudaIndex,
    reason: 'NVIDIA GPU detected; using the CUDA 12.8 wheel',
  }
}

export function buildPipInstallArgs(specs, indexUrl) {
  return ['-m', 'pip', 'install', '--disable-pip-version-check', '--index-url', indexUrl, ...specs]
}

/** Ordered pip attempts for a package mirror pair; torch never uses this helper. */
export function buildPipAttempts(specs, indexes) {
  return [...new Set((indexes || []).filter(Boolean))].map((index) => ({
    index,
    args: buildPipInstallArgs(specs, index),
  }))
}

export function transformersInstallSpecs(recipe = RUNTIME_RECIPE) {
  return [
    `${recipe.packages.transformers.name}==${recipe.packages.transformers.version}`,
    `${recipe.packages.numpy.name}==${recipe.packages.numpy.version}`,
  ]
}

/** Torch always comes from its wheel index, never from PyPI or an alternate mirror. */
export function buildTorchInstallArgs(backend, { force = false, recipe = RUNTIME_RECIPE } = {}) {
  const torch = recipe.packages.torch
  const index = backend === 'cuda' ? torch.cudaIndex : torch.cpuIndex
  const args = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps']
  if (force) args.push('--force-reinstall')
  args.push(`${torch.name}==${torch.version}`, '--index-url', index)
  return args
}

/** Compare installed torch against the exact recipe version and wheel family. */
export function torchBuildMatches(info, backend, recipe = RUNTIME_RECIPE) {
  if (!info || backend === undefined) return false
  const rawVersion = info.version ?? info.torchVersion ?? info.torch ?? ''
  const version = String(rawVersion).split('+')[0]
  if (version !== recipe.packages.torch.version) return false
  const cuda = info.cuda ?? info.cudaVersion ?? ''
  if (backend === 'cuda') return String(cuda) === recipe.packages.torch.cuda
  return !cuda || String(cuda) === 'None' || String(cuda) === 'null'
}

/** Exact-version checks after the packages have been loaded by the venv interpreter. */
export function runtimeRecipeMismatches(info, backend, recipe = RUNTIME_RECIPE) {
  if (!info) return ['the runtime probe returned no data']
  const problems = []
  if (!torchBuildMatches(info, backend, recipe)) {
    const expected = backend === 'cuda'
      ? `torch ${recipe.packages.torch.version} with CUDA ${recipe.packages.torch.cuda}`
      : `torch ${recipe.packages.torch.version} CPU`
    problems.push(`expected ${expected}; found torch ${info.torch ?? info.version ?? 'unknown'} (CUDA ${info.cuda ?? 'none'})`)
  }
  if (String(info.transformers ?? '') !== recipe.packages.transformers.version) {
    problems.push(`expected transformers ${recipe.packages.transformers.version}; found ${info.transformers ?? 'missing'}`)
  }
  if (String(info.numpy ?? '') !== recipe.packages.numpy.version) {
    problems.push(`expected numpy ${recipe.packages.numpy.version}; found ${info.numpy ?? 'missing'}`)
  }
  return problems
}

/** Serializable receipt persisted only after the runtime has been verified. */
export function recipeReceipt(backend, recipe = RUNTIME_RECIPE, pythonVersion = recipe.python.version) {
  return {
    schema: recipe.schema,
    python: { version: pythonVersion, architecture: recipe.python.architecture },
    torch: {
      version: recipe.packages.torch.version,
      backend,
      cuda: backend === 'cuda' ? recipe.packages.torch.cuda : null,
      index: backend === 'cuda' ? recipe.packages.torch.cudaIndex : recipe.packages.torch.cpuIndex,
    },
    transformers: recipe.packages.transformers.version,
    numpy: recipe.packages.numpy.version,
  }
}
