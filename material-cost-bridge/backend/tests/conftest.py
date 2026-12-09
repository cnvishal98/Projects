import os

os.environ.setdefault("MCB_STORE", "memory")
os.environ.setdefault("MCB_CALC_PROCESS", "0")   # calculate in the test process (one test checks the worker)
