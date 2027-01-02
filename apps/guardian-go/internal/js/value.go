package js

import (
	"math"
	"sort"
	"strconv"
	"strings"
)

// A JavaScript value, as JSON.parse makes it and JSON.stringify reads it:
//
//	null       nil
//	undefined  Undefined (never produced by Parse; skipped in objects, null in arrays)
//	boolean    bool
//	number     float64
//	string     string (WTF-8, see the package comment)
//	array      []any
//	object     *Object
//
// Stringify also accepts Go values (see Stringify).

// UndefinedType is the type of Undefined.
type UndefinedType struct{}

// Undefined is JavaScript's undefined: an object property holding it is absent.
var Undefined = UndefinedType{}

// Object is a JavaScript object with JSON-able properties, in JavaScript's property order:
// integer-like keys ("0", "1", ... below 2^32 - 1) first in ascending order, then the other keys
// in insertion order. Assigning an existing key keeps its position. The zero value is empty.
type Object struct {
	keys []string
	vals map[string]any
}

// NewObject makes an empty object.
func NewObject() *Object { return &Object{vals: map[string]any{}} }

// Set assigns o[key] = v (o.key = v) and returns o, so objects can be built in one expression.
func (o *Object) Set(key string, v any) *Object {
	if o.vals == nil {
		o.vals = map[string]any{}
	}
	if _, ok := o.vals[key]; !ok {
		o.keys = append(o.keys, key)
	}
	o.vals[key] = v
	return o
}

// Get is o[key]: the value and whether the property exists. A missing property reads as
// Undefined.
func (o *Object) Get(key string) (any, bool) {
	if o == nil {
		return Undefined, false
	}
	v, ok := o.vals[key]
	if !ok {
		return Undefined, false
	}
	return v, true
}

// Value is o[key] (Undefined when missing).
func (o *Object) Value(key string) any {
	v, _ := o.Get(key)
	return v
}

// Has reports whether the property exists (the in operator, own properties only).
func (o *Object) Has(key string) bool {
	_, ok := o.Get(key)
	return ok
}

// Delete is delete o[key].
func (o *Object) Delete(key string) {
	if o == nil {
		return
	}
	if _, ok := o.vals[key]; !ok {
		return
	}
	delete(o.vals, key)
	for i, k := range o.keys {
		if k == key {
			o.keys = append(o.keys[:i:i], o.keys[i+1:]...)
			break
		}
	}
}

// Len is the number of properties.
func (o *Object) Len() int {
	if o == nil {
		return 0
	}
	return len(o.keys)
}

// Keys returns the property names in JavaScript's order (Object.keys).
func (o *Object) Keys() []string {
	if o == nil {
		return nil
	}
	var idx, rest []string
	for _, k := range o.keys {
		if isArrayIndex(k) {
			idx = append(idx, k)
		} else {
			rest = append(rest, k)
		}
	}
	if len(idx) == 0 {
		return append([]string(nil), o.keys...)
	}
	sort.SliceStable(idx, func(i, j int) bool {
		a, _ := strconv.ParseUint(idx[i], 10, 64)
		b, _ := strconv.ParseUint(idx[j], 10, 64)
		return a < b
	})
	return append(idx, rest...)
}

// Clone is a shallow copy ({...o}).
func (o *Object) Clone() *Object {
	c := NewObject()
	for _, k := range o.Keys() {
		c.Set(k, o.vals[k])
	}
	return c
}

// Assign copies src's properties into o, in src's order (Object.assign, or the spread
// {...o, ...src}), and returns o.
func (o *Object) Assign(src *Object) *Object {
	for _, k := range src.Keys() {
		o.Set(k, src.vals[k])
	}
	return o
}

// isArrayIndex: a canonical decimal integer below 2^32 - 1 (such keys come first in an object).
func isArrayIndex(k string) bool {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < '0' || k[i] > '9' {
			return false
		}
	}
	n, err := strconv.ParseUint(k, 10, 64)
	return err == nil && n < math.MaxUint32
}

// TypeOf is JavaScript's typeof for a value of this package: "undefined", "object" (null,
// arrays, objects), "boolean", "number" or "string".
func TypeOf(v any) string {
	switch v.(type) {
	case UndefinedType:
		return "undefined"
	case bool:
		return "boolean"
	case float64:
		return "number"
	case string:
		return "string"
	}
	return "object"
}

// IsPlainObject: typeof v === 'object' && v !== null && !Array.isArray(v).
func IsPlainObject(v any) bool {
	_, ok := v.(*Object)
	return ok
}

// Truthy is JavaScript's ToBoolean.
func Truthy(v any) bool {
	switch x := v.(type) {
	case nil, UndefinedType:
		return false
	case bool:
		return x
	case float64:
		return x != 0 && !math.IsNaN(x)
	case string:
		return x != ""
	}
	return true
}

// StrictEqual is ===, for the values of this package (objects and arrays by identity).
func StrictEqual(a, b any) bool {
	switch x := a.(type) {
	case nil:
		return b == nil
	case UndefinedType:
		_, ok := b.(UndefinedType)
		return ok
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case float64:
		y, ok := b.(float64)
		return ok && x == y
	case string:
		y, ok := b.(string)
		return ok && x == y
	case *Object:
		y, ok := b.(*Object)
		return ok && x == y
	case []any:
		y, ok := b.([]any)
		return ok && len(x) == len(y) && (len(x) == 0 || &x[0] == &y[0])
	}
	return false
}

// ToString is JavaScript's String(v) for a value of this package.
func ToString(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case UndefinedType:
		return "undefined"
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return NumberToString(x)
	case string:
		return x
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			switch e.(type) {
			case nil, UndefinedType:
			default:
				parts[i] = ToString(e)
			}
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

// DeepEqual compares two values of this package structurally: objects by their key sets and
// values (property order ignored), arrays element by element, numbers with ==.
func DeepEqual(a, b any) bool {
	switch x := a.(type) {
	case []any:
		y, ok := b.([]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for i := range x {
			if !DeepEqual(x[i], y[i]) {
				return false
			}
		}
		return true
	case *Object:
		y, ok := b.(*Object)
		if !ok || x.Len() != y.Len() {
			return false
		}
		for _, k := range x.keys {
			yv, ok := y.Get(k)
			if !ok || !DeepEqual(x.vals[k], yv) {
				return false
			}
		}
		return true
	}
	return StrictEqual(a, b)
}
