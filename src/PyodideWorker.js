
// Simple background processor WebWorker for executing Python code
// with Pyodide.  A web worker is used instead of calling Pyodide directly
// mostly so that the user can interrupt long-running commands easily
// (by terminating and restarting the web worker), and keep using the
// editor while long-running tasks are executing.


import {
  loadPyodide
} from 'pyodide';


async function load_pyodide_if_needed(index_url = '/') {
  if(self.pyodide)
    return true;
  postMessage({message: 'initializing'});
  try {
    self.pyodide = await loadPyodide({indexURL: index_url});
    postMessage({message: 'loading'});
    await self.pyodide.loadPackage('sympy', {checkIntegrity: false});
    await self.pyodide.runPythonAsync(pyodide_initcode_string);
    await self.pyodide.runPythonAsync(pyodide_sympy_to_expr_code);
  } catch(e) {
    postMessage({message: 'init_error', error_message: e.message});
    return false;
  }
  postMessage({message: 'ready'});
  return true;
}

async function pump_message_queue() {
  const queue = self.message_queue ?? [];
  while(queue.length > 0) {
    const message = queue.shift();
    await handle_message(message);
  }
}

function enqueue_message(message) {
  self.message_queue ??= [];
  self.message_queue.push(message);
}

async function handle_message(message) {
  if(message.command === 'sympy_command') {
    const index_path = message.pyodide_index_path;
    const is_ready = await load_pyodide_if_needed(index_path);
    if(is_ready)
      await run_sympy_command(message.code);
  }
}

async function run_sympy_command(code) {
  const start_time = Date.now();
  postMessage({message: 'running'});
  let result = await self.pyodide.runPythonAsync(code);  // TODO: may need to check for self.pyodide === null
  // Convert the Python result object to JS.
  // create_pyproxies:false is used to fully convert the result object
  // and its fields to JS (it's shallow anyways), so that we don't have
  // to worry about PyProxy objects.
  const result_js = result.toJs({create_pyproxies: false});
  const elapsed_time = Date.now() - start_time;
  result = {elapsed_time: elapsed_time, ...result_js};
  // TODO: update this to reflect multi-result array
  /* result: {
       result_grid: [
         {srepr: ..., latex: ...,
         row: 1, col: 1}, ...],
       elapsed_time: 123.4,
       error: { ... }
     }
  */
  postMessage({ message: 'command_finished', result: result });
}


onmessage = async (event) => {
  enqueue_message(event.data);
  pump_message_queue();
};


// "Helper" initialization Python code for interfacing with Pyodide.
//
// We need to make sure SymPy itself is imported, and need a few extra
// convenience functions for Expr->SymPy conversions.
// Basically, we try to translate everything involved with building SymPy
// expressions into direct function calls (and literals like numbers), avoiding
// infix operators like x+y in favor of Add(x,y).  Things like PrefixExpr('-', x)
// become negate(x), etc.
//
// It's kept here in an inline string instead of being a separate .py file
// for simplicity, so that we don't have to fetch it in a separate HTTP request
// or deal with building a "wheel" for it which is what Pyodide prefers.
const pyodide_initcode_string = `
from sympy import *

def log2(x): return log(x,2)
def log10(x): return log(x,10)
def divide(x,y): return S(x)/S(y)
def subtract(x,y): return S(x)-S(y)
def negate(x): return -S(x)
`;


// SymPy Python prelude code for converting SymPy results.
//
// This should be executed after pyodide_initcode_string, but it's not included
// as part of the generated code when exporting expressions via
// do_export_stack_item_as_sympy().
//
// This utility class attempts to convert SymPy result expressions back into
// rpnlatex Expr trees.  This could be done on the Javascript side instead,
// but because of Pyodide's object-proxy scheme it's better to do it directly
// in Python (otherwise we wind up creating a lot of proxies as the SymPy
// expression trees are traversed).
//
// The result of this "conversion" is a single string of Javascript code to
// be eval()'d, which creates the corresponding Expr tree.  This is the Python
// counterpart to the JS ExprToSymPy class.
//
// The result(s) are returned as a "grid of cells" list to support multiple results
// from things like solve() which may find multiple roots for each of multiple
// variables (when solving simultaneous equations).  Normally the "grid" is a
// single 1x1 cell with row=col=1.
const pyodide_sympy_to_expr_code = `
def sympy_result_to_expr_grids(sympy_result):
  def convert_sympy_expr(expr, row, col):
    expr = expr.doit()
    return { 'srepr': srepr(expr), 'latex': latex(expr), 'row': row, 'col': col }
  def convert_result(result_expr):
    sympy_result_rows = result_expr if type(result_expr) is list else [result_expr]
    result_grid = []
    for row_index, row in enumerate(sympy_result_rows):
      if type(row) is dict:
        col = 1
        for key, value in row.items():
          result_grid.append(convert_sympy_expr(Eq(key, value), row_index+1, col))
          col += 1
      else:
        result_grid.append(convert_sympy_expr(row, row_index+1, 1))
    return result_grid
  sympy_result = sympy_result if type(sympy_result) is tuple else (sympy_result,)
  return [convert_result(result_expr) for result_expr in sympy_result]
`;


export { pyodide_initcode_string, pyodide_sympy_to_expr_code };
