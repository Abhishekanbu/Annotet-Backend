from pydantic import ValidationError
from typing import Dict

def pydantic_error_handling (e: ValidationError):
    error_details = {}
    for error in e.errors():
        field = error['loc'][0]
        error_type = error['type']
        msg = error['msg']
        
        # Handle different error types
        if error_type == 'missing':
            error_details[field] = f"Missing required field: {field}"
        elif error_type == 'type_error':
            expected_type = error['ctx']['expected_type'] if 'ctx' in error else 'unknown'
            error_details[field] = f"Expected type {expected_type}" #, got {type(input_data.get(field))}"
        else:
            error_details[field] = msg

    return error_details