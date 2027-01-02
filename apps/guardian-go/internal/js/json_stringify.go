package js

import (
	"fmt"
	"math"
	"reflect"
	"strings"
)

// Marshaler is a Go type that knows its JavaScript value (an *Object for a union-shaped result,
// say). Stringify and ToValue call it.
type Marshaler interface {
	JSValue() any
}

// Stringify is JSON.stringify(v): no spaces, properties in order, JavaScript escaping (only ",
// \ and control characters are escaped; < > & U+2028 U+2029 and non-ASCII stay raw; a lone
// surrogate is written as \udXXX), JavaScript number formatting (1e+21, 1.5), NaN and Infinity
// as null, undefined properties left out.
//
// Besides the values Parse makes, v may hold Go values (see ToValue): structs (fields in
// declaration order, named by a `js:"name"` tag), pointers, slices (nil is []), ints, strings,
// bools, Marshaler.
func Stringify(v any) (string, error) {
	return StringifyIndent(v, "")
}

// StringifyIndent is JSON.stringify(v, null, indent) (indent "" is the compact form).
func StringifyIndent(v any, indent string) (string, error) {
	jv, err := ToValue(v)
	if err != nil {
		return "", err
	}
	if _, ok := jv.(UndefinedType); ok {
		return "", fmt.Errorf("js: JSON.stringify(undefined) has no text")
	}
	var b strings.Builder
	if err := writeValue(&b, jv, indent, ""); err != nil {
		return "", err
	}
	return b.String(), nil
}

// MustStringify is Stringify for values known to be JSON-able (it panics otherwise).
func MustStringify(v any) string {
	s, err := Stringify(v)
	if err != nil {
		panic(err)
	}
	return s
}

func writeValue(b *strings.Builder, v any, indent, cur string) error {
	switch x := v.(type) {
	case nil:
		b.WriteString("null")
	case bool:
		if x {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			b.WriteString("null")
		} else {
			b.WriteString(NumberToString(x))
		}
	case string:
		Quote(b, x)
	case []any:
		if len(x) == 0 {
			b.WriteString("[]")
			return nil
		}
		inner := cur + indent
		b.WriteByte('[')
		for i, e := range x {
			if i > 0 {
				b.WriteByte(',')
			}
			if indent != "" {
				b.WriteByte('\n')
				b.WriteString(inner)
			}
			if _, ok := e.(UndefinedType); ok {
				e = nil
			}
			if err := writeValue(b, e, indent, inner); err != nil {
				return err
			}
		}
		if indent != "" {
			b.WriteByte('\n')
			b.WriteString(cur)
		}
		b.WriteByte(']')
	case *Object:
		inner := cur + indent
		n := 0
		b.WriteByte('{')
		for _, k := range x.Keys() {
			e := x.vals[k]
			if _, ok := e.(UndefinedType); ok {
				continue
			}
			if n > 0 {
				b.WriteByte(',')
			}
			n++
			if indent != "" {
				b.WriteByte('\n')
				b.WriteString(inner)
			}
			Quote(b, k)
			b.WriteByte(':')
			if indent != "" {
				b.WriteByte(' ')
			}
			if err := writeValue(b, e, indent, inner); err != nil {
				return err
			}
		}
		if n > 0 && indent != "" {
			b.WriteByte('\n')
			b.WriteString(cur)
		}
		b.WriteByte('}')
	default:
		// A Go value inside an object or array (NewObject().Set("pid", 7)).
		jv, err := ToValue(v)
		if err != nil {
			return err
		}
		return writeValue(b, jv, indent, cur)
	}
	return nil
}

// Quote writes s as a JSON string literal the way JSON.stringify does.
func Quote(b *strings.Builder, s string) {
	const hex = "0123456789abcdef"
	b.WriteByte('"')
	for i := 0; i < len(s); {
		c := s[i]
		if c < 0x80 {
			switch {
			case c == '"':
				b.WriteString(`\"`)
			case c == '\\':
				b.WriteString(`\\`)
			case c == '\b':
				b.WriteString(`\b`)
			case c == '\f':
				b.WriteString(`\f`)
			case c == '\n':
				b.WriteString(`\n`)
			case c == '\r':
				b.WriteString(`\r`)
			case c == '\t':
				b.WriteString(`\t`)
			case c < 0x20:
				b.WriteString(`\u00`)
				b.WriteByte(hex[c>>4])
				b.WriteByte(hex[c&0xF])
			default:
				b.WriteByte(c)
			}
			i++
			continue
		}
		r, n := decodeRune(s, i)
		if r >= 0xD800 && r <= 0xDFFF {
			b.WriteString(`\u`)
			b.WriteByte(hex[r>>12&0xF])
			b.WriteByte(hex[r>>8&0xF])
			b.WriteByte(hex[r>>4&0xF])
			b.WriteByte(hex[r&0xF])
		} else {
			b.WriteString(s[i : i+n])
		}
		i += n
	}
	b.WriteByte('"')
}

var (
	marshalerType = reflect.TypeOf((*Marshaler)(nil)).Elem()
	objectType    = reflect.TypeOf((*Object)(nil))
)

// ToValue converts a Go value to a value of this package (what JSON.parse(JSON.stringify(v))
// would give, except that objects and arrays keep their identity where they already are values
// of this package):
//
//   - nil, bool, string, float64, []any, *Object and Undefined are kept;
//   - Marshaler: its JSValue();
//   - integers and floats become float64;
//   - a nil pointer or interface is null (Undefined in a struct field tagged "omitempty");
//   - slices and arrays become []any (a nil slice is []);
//   - a struct becomes an *Object: its exported fields in declaration order, named by the tag
//     `js:"name"` (or `js:"name,omitempty"`: left out when nil, i.e. a nil pointer, interface
//     or slice, or Undefined). Fields tagged `js:"-"` are skipped.
//   - map[string]T is refused: a Go map has no property order.
func ToValue(v any) (any, error) {
	switch x := v.(type) {
	case nil, bool, string, float64, UndefinedType, *Object:
		return v, nil
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			c, err := ToValue(e)
			if err != nil {
				return nil, err
			}
			out[i] = c
		}
		return out, nil
	case Marshaler:
		return ToValue(x.JSValue())
	}
	return reflectValue(reflect.ValueOf(v))
}

func reflectValue(rv reflect.Value) (any, error) {
	if !rv.IsValid() {
		return nil, nil
	}
	if rv.Type().Implements(marshalerType) && (rv.Kind() != reflect.Pointer || !rv.IsNil()) {
		return ToValue(rv.Interface().(Marshaler).JSValue())
	}
	if rv.Type() == objectType {
		if rv.IsNil() {
			return nil, nil
		}
		return rv.Interface(), nil
	}
	switch rv.Kind() {
	case reflect.Pointer, reflect.Interface:
		if rv.IsNil() {
			return nil, nil
		}
		return reflectValue(rv.Elem())
	case reflect.Bool:
		return rv.Bool(), nil
	case reflect.String:
		return rv.String(), nil
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return float64(rv.Int()), nil
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return float64(rv.Uint()), nil
	case reflect.Float32, reflect.Float64:
		return rv.Float(), nil
	case reflect.Slice, reflect.Array:
		out := make([]any, rv.Len())
		for i := range out {
			e, err := reflectValue(rv.Index(i))
			if err != nil {
				return nil, err
			}
			out[i] = e
		}
		return out, nil
	case reflect.Struct:
		if rv.Type() == reflect.TypeOf(Undefined) {
			return Undefined, nil
		}
		o := NewObject()
		t := rv.Type()
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			if !f.IsExported() {
				continue
			}
			name, omit, skip := fieldTag(f)
			if skip {
				continue
			}
			fv := rv.Field(i)
			if omit && isAbsent(fv) {
				continue
			}
			e, err := reflectValue(fv)
			if err != nil {
				return nil, err
			}
			o.Set(name, e)
		}
		return o, nil
	}
	return nil, fmt.Errorf("js: %s has no JavaScript value", rv.Type())
}

func fieldTag(f reflect.StructField) (name string, omit, skip bool) {
	tag, ok := f.Tag.Lookup("js")
	if !ok {
		return f.Name, false, false
	}
	if tag == "-" {
		return "", false, true
	}
	name, opts, _ := strings.Cut(tag, ",")
	if name == "" {
		name = f.Name
	}
	return name, opts == "omitempty", false
}

func isAbsent(v reflect.Value) bool {
	switch v.Kind() {
	case reflect.Pointer, reflect.Interface, reflect.Slice, reflect.Map:
		if v.IsNil() {
			return true
		}
		if v.Kind() == reflect.Interface {
			_, u := v.Interface().(UndefinedType)
			return u
		}
	case reflect.Struct:
		return v.Type() == reflect.TypeOf(Undefined)
	}
	return false
}
